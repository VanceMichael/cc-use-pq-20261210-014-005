import { createHash } from 'node:crypto';
import { readReceiptSources } from '../archive/kit-receipt.js';
import { resolveInspections, type InspectionNote } from './reinspection.js';
import { verifyTryout, type Outcome, type Tryout } from './trials.js';
import { acceptDeliveries, type Envelope, type Layer } from './intake.js';
import { assemblyPlan } from './assembly.js';
import { pieceRowDigest, openSheet, type Piece } from '../sheet.js';
import { canonicalJSON } from '../canonical.js';
import {
  partKey, samePart, scopeKeys, type ImpactScope, type PartRef,
} from './rework-scope.js';
import type { SuspensionDecisionRead } from '../archive/rework-decision.js';

/** 一次实际部件变化的身份记录。部件编号（id）可以沿用，变化由指纹与 changeId 区分。 */
export interface ReworkChange {
  changeId: string;
  date: string;
  layer: Layer;
  piece: number;
  reason: string;
  serial: string;
  claimedEdition: number;
  /** 变化前该层原件的字节摘要 */
  beforeFingerprint: string;
  /** 变化后该层原件的字节摘要 */
  afterFingerprint: string;
  /** 变化前目标部件行（14 字节记录）摘要 */
  pieceRowBefore: string;
  /** 变化后目标部件行摘要 */
  pieceRowAfter: string;
  /** 目标部件本身的内容是否真的发生变化 */
  contentChanged: boolean;
}

export interface ReworkChangeInput {
  changeId: string;
  date: string;
  layer: Layer;
  piece: number;
  reason: string;
  serial: string;
  claimedEdition: number;
  raw: Buffer;
  beforeFingerprint?: string;
}

export interface ReworkRound {
  roundId: string;
  /** 本轮试贴与复检所依据的那次实际变化 */
  changeId: string;
  participant: string;
  actions: Tryout[];
  notes: InspectionNote[];
}

export type PartState = 'cleared' | 'restored' | 'pending';

export interface PartBasis {
  generation: 'original' | 'rework';
  changeId: string | null;
  roundId: string | null;
  noteId: string;
  inspector: string;
  checkedIndex: number;
}

export interface ReworkPartStatus {
  layer: Layer;
  piece: number;
  state: PartState;
  /** 是否恢复展示资格 */
  eligible: boolean;
  basis: PartBasis | null;
  reasons: string[];
}

export interface EvaluatedRound {
  round: ReworkRound;
  outcome: Outcome;
  clearances: Map<string, PartBasis>;
  discarded: { id: string; reason: string }[];
}

export interface ReworkEvaluation {
  handoverId: string;
  date: string;
  origin: string;
  destination: string | null;
  edition: number;
  decisionId: string;
  scope: ImpactScope;
  changes: (ReworkChange & { deltaSerial: string })[];
  rounds: EvaluatedRound[];
  parts: ReworkPartStatus[];
  eligible: PartRef[];
  pending: PartRef[];
  digest: string;
}

export function sha256Raw(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function validateChangeInput(input: ReworkChangeInput) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(input.changeId)
      || !/^\d{4}-\d{2}-\d{2}$/.test(input.date)
      || !(['A', 'B', 'C'] as const).includes(input.layer)
      || !Number.isInteger(input.piece) || input.piece < 1 || input.piece > 65535
      || !/^[a-z][a-z0-9-]{0,31}$/.test(input.serial)
      || !Number.isInteger(input.claimedEdition) || input.claimedEdition < 1 || input.claimedEdition > 65535
      || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 250
      || !Buffer.isBuffer(input.raw) || input.raw.length === 0) {
    throw new RangeError('返工变化记录格式无效：' + (input.changeId ?? '?'));
  }
}

/** 用封存的旧凭据复算变化前后身份，并确认变更目标落在暂停影响范围内。 */
export function prepareChanges(
  decision: SuspensionDecisionRead,
  declarations: readonly ReworkChangeInput[],
): ReworkChange[] {
  if (!Array.isArray(declarations) || declarations.length === 0 || declarations.length > 32) {
    throw new RangeError('返工变化数量无效');
  }
  const seen = new Set<string>();
  const closureKeySet = scopeKeys(decision.scope);
  return declarations.map((input: ReworkChangeInput) => {
    validateChangeInput(input);
    if (seen.has(input.changeId)) {
      throw new RangeError('返工变化编号重复：' + input.changeId);
    }
    seen.add(input.changeId);
    const target: PartRef = { layer: input.layer, piece: input.piece };
    if (!closureKeySet.has(partKey(target))) {
      throw new RangeError('返工变更超出本次暂停影响范围：' + partKey(target));
    }
    const sheet = openSheet(input.raw);
    if (sheet.layer !== input.layer || sheet.edition !== input.claimedEdition
        || sheet.edition !== decision.document.edition) {
      throw new RangeError('返工新件的层次或版号与决定不符：' + input.changeId);
    }
    const nextPiece = sheet.pieces.find((p: Piece) => p.id === input.piece);
    if (!nextPiece) {
      throw new RangeError('新部件沿用的编号不在新层文件中：' + partKey(target));
    }
    const oldAdmitted = decision.receipt.intake.selected[input.layer];
    if (!oldAdmitted) {
      throw new RangeError('原凭据缺少该层来件：' + input.layer);
    }
    const oldPiece = oldAdmitted.sheet.pieces.find((p: Piece) => p.id === input.piece);
    if (!oldPiece) {
      throw new RangeError('原层文件中找不到被更换的编号：' + partKey(target));
    }
    const beforeFingerprint = input.beforeFingerprint ?? oldAdmitted.fingerprint;
    if (beforeFingerprint !== oldAdmitted.fingerprint) {
      throw new RangeError('返工变化声明的旧件摘要与已交付凭据不符：' + input.changeId);
    }
    const pieceRowBefore = pieceRowDigest(oldPiece);
    const pieceRowAfter = pieceRowDigest(nextPiece);
    return {
      changeId: input.changeId,
      date: input.date,
      layer: input.layer,
      piece: input.piece,
      reason: input.reason.trim(),
      serial: input.serial,
      claimedEdition: input.claimedEdition,
      beforeFingerprint,
      afterFingerprint: sha256Raw(input.raw),
      pieceRowBefore,
      pieceRowAfter,
      contentChanged: pieceRowBefore !== pieceRowAfter || beforeFingerprint !== sha256Raw(input.raw),
    };
  });
}

function applyChanges(sources: Envelope[], changes: ReworkChange[], delta: Envelope[]): Envelope[] {
  const current = sources.map(envelope => ({ ...envelope }));
  for (const change of changes) {
    const replacement = delta.find(envelope => sha256Raw(envelope.raw) === change.afterFingerprint);
    if (!replacement) {
      throw new RangeError('返工增量缺少变化 ' + change.changeId + ' 的新原件');
    }
    if (replacement.serial !== change.serial
        || replacement.claimedLayer !== change.layer
        || replacement.claimedEdition !== change.claimedEdition) {
      throw new RangeError('返工增量的收件标签与变化记录不符：' + change.changeId);
    }
    const byFingerprint = current.findIndex(envelope =>
      envelope.claimedLayer === change.layer && sha256Raw(envelope.raw) === change.beforeFingerprint);
    const index = byFingerprint >= 0
      ? byFingerprint
      : current.findIndex(envelope => envelope.claimedLayer === change.layer);
    if (index < 0) {
      throw new RangeError('原凭据来件中找不到变更层：' + change.layer);
    }
    current[index] = {
      serial: change.serial,
      claimedLayer: change.layer,
      claimedEdition: change.claimedEdition,
      raw: Buffer.from(replacement.raw),
    };
  }
  return current;
}

function parentRef(plan: ReturnType<typeof assemblyPlan>, ref: PartRef): PartRef | null {
  const placement = plan.placements.find(p => p.layer === ref.layer && p.id === ref.piece);
  if (!placement) {
    return null;
  }
  const level = ['A', 'B', 'C'].indexOf(placement.layer);
  if (level <= 0) {
    return null;
  }
  return { layer: (['A', 'B', 'C'] as Layer[])[level - 1]!, piece: placement.under };
}

export interface EvaluateInput {
  handoverId: string;
  date: string;
  origin: string;
  destination?: string;
  decision: SuspensionDecisionRead;
  changes: ReworkChange[];
  deltaEnvelopes: Envelope[];
  rounds: ReworkRound[];
}

/**
 * 复算局部返工交接的完整状态：
 * 旧凭据 -> 应用实际变化 -> 新拼装方案 -> 逐轮试贴/独立复检 -> 与暂停闭包合并。
 * 所有结论都由包内字节重新计算，不依赖网络或外部目录。
 */
export function evaluateReworkState(input: EvaluateInput): ReworkEvaluation {
  const { decision, changes, deltaEnvelopes, rounds } = input;
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(input.handoverId)
      || !/^\d{4}-\d{2}-\d{2}$/.test(input.date)
      || !/^[a-z][a-z0-9-]{0,31}$/.test(input.origin)) {
    throw new RangeError('返工交接身份信息无效');
  }
  if (input.destination !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(input.destination)) {
    throw new RangeError('接收展台标记无效');
  }
  const changeById = new Map(changes.map(change => [change.changeId, change]));
  const roundIds = new Set<string>();
  for (const round of rounds) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(round.roundId) || roundIds.has(round.roundId)) {
      throw new RangeError('返工轮次编号无效或重复：' + round.roundId);
    }
    roundIds.add(round.roundId);
    if (!changeById.has(round.changeId)) {
      throw new RangeError('返工轮次未关联到实际变化：' + round.roundId);
    }
  }

  const sources = readReceiptSources(decision.receiptBytes);
  const currentInputs = applyChanges(sources, changes, deltaEnvelopes);
  const board = decision.receipt.board;
  const intake = acceptDeliveries(currentInputs, board.edition);
  const plan = assemblyPlan(intake, board);
  if (intake.edition !== decision.document.edition || plan.edition !== decision.document.edition) {
    throw new RangeError('返工后版号与暂停决定不一致');
  }

  const evaluatedRounds: EvaluatedRound[] = [];
  const reworkBasis = new Map<string, PartBasis>();
  for (const round of rounds) {
    const change = changeById.get(round.changeId)!;
    const outcome = verifyTryout(plan, round.participant, round.actions);
    const anchor = outcome.accepted.find(action =>
      action.layer === change.layer && action.piece === change.piece
      && action.fingerprint === change.afterFingerprint);
    if (!anchor) {
      throw new RangeError('返工轮次 ' + round.roundId + ' 没有锚定到实际变化 ' + change.changeId
        + '（同编号新件摘要 ' + change.afterFingerprint.slice(0, 12) + '）');
    }
    const view = resolveInspections(intake, plan, outcome, round.notes);
    if (view.discardedNotes.length) {
      throw new RangeError('返工轮次 ' + round.roundId + ' 含无法关联本次变化的复检单：'
        + view.discardedNotes.map(n => n.id).join( ','));
    }
    const clearances = new Map<string, PartBasis>();
    for (const row of view.rows) {
      if (row.status !== 'cleared' || !row.inspection) {
        continue;
      }
      const note = round.notes.find(n => n.id === row.inspection);
      if (!note) {
        continue;
      }
      const basis: PartBasis = {
        generation: 'rework', changeId: round.changeId, roundId: round.roundId,
        noteId: note.id, inspector: note.inspector, checkedIndex: note.checkedIndex,
      };
      clearances.set(partKey({ layer: row.layer, piece: row.piece }), basis);
      reworkBasis.set(partKey({ layer: row.layer, piece: row.piece }), basis);
    }
    evaluatedRounds.push({ round, outcome, clearances, discarded: view.discardedNotes });
  }

  const originalRows = new Map(decision.view.rows.map(row => [partKey({ layer: row.layer, piece: row.piece }), row]));
  const originalNotes = new Map(decision.notes.map(note => [note.id, note]));
  const closureKeySet = scopeKeys(decision.scope);
  const parts: ReworkPartStatus[] = [];

  for (const placement of plan.placements) {
    const ref: PartRef = { layer: placement.layer, piece: placement.id };
    const key = partKey(ref);
    const fresh = reworkBasis.get(key);
    if (fresh) {
      parts.push({ layer: ref.layer, piece: ref.piece, state: 'restored', eligible: true, basis: fresh, reasons: [] });
      continue;
    }
    if (closureKeySet.has(key)) {
      const reasons: string[] = [];
      const isTarget = decision.scope.targets.some(target => samePart(target, ref));
      if (isTarget) {
        reasons.push('被扣留的底件已撤下；同编号新部件对应的实际变化尚未完成独立复检');
      } else {
        const parent = parentRef(plan, ref);
        reasons.push(parent
          ? '支撑链上的 ' + partKey(parent) + ' 尚未在新底件的实际变化上恢复确认，本件仍须重新复检'
          : '尚未在新底件对应的实际变化上重新确认');
      }
      parts.push({ layer: ref.layer, piece: ref.piece, state: 'pending', eligible: false, basis: null, reasons });
      continue;
    }
    const original = originalRows.get(key);
    if (original?.status === 'cleared' && original.inspection) {
      const note = originalNotes.get(original.inspection);
      parts.push({
        layer: ref.layer, piece: ref.piece, state: 'cleared', eligible: true,
        basis: note ? {
          generation: 'original', changeId: null, roundId: null,
          noteId: note.id, inspector: note.inspector, checkedIndex: note.checkedIndex,
        } : {
          generation: 'original', changeId: null, roundId: null,
          noteId: original.inspection, inspector: 'independent-inspector', checkedIndex: 0,
        },
        reasons: [],
      });
    } else {
      parts.push({
        layer: ref.layer, piece: ref.piece, state: 'pending', eligible: false, basis: null,
        reasons: original?.problems?.length ? original.problems : ['原复检结论未放行该部件'],
      });
    }
  }
  for (const rejected of plan.rejected) {
    const key = partKey({ layer: rejected.layer, piece: rejected.id });
    if (parts.some(p => p.layer === rejected.layer && p.piece === rejected.id)) {
      continue;
    }
    parts.push({
      layer: rejected.layer, piece: rejected.id, state: 'pending', eligible: false, basis: null,
      reasons: ['拼装核验未通过：' + rejected.reason],
    });
  }
  parts.sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.piece - b.piece);

  const eligible = parts.filter(p => p.eligible).map(p => ({ layer: p.layer, piece: p.piece }));
  const pending = parts.filter(p => !p.eligible).map(p => ({ layer: p.layer, piece: p.piece }));

  const body = {
    handoverId: input.handoverId, date: input.date, origin: input.origin,
    destination: input.destination ?? null, edition: decision.document.edition,
    decisionId: decision.document.decisionId, scope: decision.scope,
    changes: changes.map(change => ({ ...change, deltaSerial: deltaEnvelopes.find(
      e => sha256Raw(e.raw) === change.afterFingerprint)?.serial ?? change.serial })),
    parts, eligible, pending,
  };
  return { ...body, rounds: evaluatedRounds, digest: createHash('sha256').update(canonicalJSON(body)).digest('hex') };
}
