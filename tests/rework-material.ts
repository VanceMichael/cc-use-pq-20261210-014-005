import { openSheet, packSheet } from '../src/sheet.js';
import type { Envelope } from '../src/desk/intake.js';
import type { Board } from '../src/desk/assembly.js';
import { assemblyPlan } from '../src/desk/assembly.js';
import { acceptDeliveries } from '../src/desk/intake.js';
import type { Tryout } from '../src/desk/trials.js';
import type { InspectionNote } from '../src/desk/reinspection.js';

/**
 * 馆校返工场景（任务 pq-20261210-014-005）：
 * A/1 是被独立复检扣留的底件，B/11、B/12 两件装饰都支撑在它上面；
 * A/2 + B/13 + C/31 是不经过 A/1 的无关展区链，必须保持开放。
 */
export const schoolBoard: Board = {
  edition: 14,
  width: 64,
  height: 48,
  required: { A: [1, 2], B: [11, 12, 13], C: [31] },
};

export const REWORK_DATE = '2026-12-11';
export const SCHOOL_ORIGIN = 'school-east';
export const OTHER_STATION = 'stand-005';
export const DECISION_ID = 'sd-20261211-school-a1';
export const HANDOVER_ID = 'rh-20261211-school-a1-partial';
export const CHANGE_ID = 'chg-base-a1-20261211';
export const RESTORE_ROUND_ID = 'round-restore-b11';

export function schoolMaterials(edition = schoolBoard.edition): Envelope[] {
  return [
    {
      serial: 'base', claimedLayer: 'A', claimedEdition: edition,
      raw: packSheet({
        edition, layer: 'A', pieces: [
          { id: 1, x: 4, y: 4, width: 20, height: 16, under: 0 },
          { id: 2, x: 36, y: 4, width: 20, height: 16, under: 0 },
        ],
      }),
    },
    {
      serial: 'decor-a', claimedLayer: 'B', claimedEdition: edition,
      raw: packSheet({
        edition, layer: 'B', pieces: [
          { id: 11, x: 6, y: 6, width: 8, height: 8, under: 1 },
          { id: 12, x: 14, y: 8, width: 8, height: 8, under: 1 },
          { id: 13, x: 38, y: 6, width: 10, height: 10, under: 2 },
        ],
      }),
    },
    {
      serial: 'top-c', claimedLayer: 'C', claimedEdition: edition,
      raw: packSheet({
        edition, layer: 'C', pieces: [
          { id: 31, x: 40, y: 8, width: 6, height: 6, under: 13 },
        ],
      }),
    },
  ];
}

/** 返工更换的同编号底件：部件号仍是 1，但几何/字节已是一次新的实际变化。 */
export function replacementBase(edition = schoolBoard.edition): Envelope {
  const original = schoolMaterials(edition)[0]!;
  const sheet = openSheet(original.raw);
  const target = sheet.pieces.find(piece => piece.id === 1)!;
  target.x = 5;
  target.width = 22;
  return { serial: 'base-rework', claimedLayer: 'A', claimedEdition: edition, raw: packSheet(sheet) };
}

/** 与返工完全无关的大批展件候选资料（多张层文件、数百个编号）。 */
export function unrelatedBatch(sheets = 6, perSheet = 60): Envelope[] {
  const result: Envelope[] = [];
  for (let s = 0; s < sheets; s++) {
    const pieces = Array.from({ length: perSheet }, (_, i) => ({
      id: 900 + s * 100 + i + 1,
      x: (i % 10) * 4,
      y: Math.floor(i / 10) * 4,
      width: 3,
      height: 3,
      under: 0,
    }));
    result.push({
      serial: `extra-batch-${s + 1}`,
      claimedLayer: 'A',
      claimedEdition: schoolBoard.edition,
      raw: packSheet({ edition: schoolBoard.edition, layer: 'A', pieces }),
    });
  }
  return result;
}

export function schoolLog(inputs: Envelope[], participant = 'tester'): Tryout[] {
  const plan = assemblyPlan(acceptDeliveries(inputs, schoolBoard.edition), schoolBoard);
  const log: Tryout[] = [];
  for (const place of plan.placements) {
    const common = { participant, layer: place.layer, piece: place.id, fingerprint: place.origin };
    log.push({ ...common, kind: 'place', index: log.length + 1 });
    log.push({ ...common, kind: 'review', index: log.length + 1 });
  }
  return log;
}

export function acceptNotebook(operations: Tryout[], inspector = 'inspector-staff'): InspectionNote[] {
  return operations.flatMap(row => row.kind === 'review' ? [{
    id: 'check-' + row.index,
    piece: row.piece,
    layer: row.layer,
    lotFingerprint: row.fingerprint,
    inspector,
    observation: 'accept' as const,
    comment: '',
    checkedIndex: row.index,
  }] : []);
}

/** 学校单独复检时对 A/1 底件出具的扣留单。 */
export function holdBaseNote(operations: Tryout[], inspector = 'inspector-chen'): InspectionNote {
  const review = operations.find(row => row.layer === 'A' && row.piece === 1 && row.kind === 'review')!;
  return {
    id: 'hold-base-a1',
    piece: 1,
    layer: 'A',
    lotFingerprint: review.fingerprint,
    inspector,
    observation: 'hold',
    comment: '底件边缘开裂，不适合展出',
    checkedIndex: review.index,
  };
}

/** 初始完整复检单：所有件先放行，其中 A/1 的最近复检动作上另有一张扣留单。 */
export function initialNotes(operations: Tryout[]): InspectionNote[] {
  return [...acceptNotebook(operations), holdBaseNote(operations)];
}

/** 新底件换上后，只恢复 B/11 一件装饰的返工轮次动作（含新 A/1 的试贴与自检）。 */
export function restoreOneDecorationActions(newBase: Envelope, decor: Envelope): Tryout[] {
  const newInputs = [newBase, decor, schoolMaterials()[2]!];
  const plan = assemblyPlan(acceptDeliveries(newInputs, schoolBoard.edition), schoolBoard);
  const baseOrigin = plan.placements.find(p => p.layer === 'A' && p.id === 1)!.origin;
  const decorOrigin = plan.placements.find(p => p.layer === 'B' && p.id === 11)!.origin;
  return [
    { index: 1, participant: 'tester', kind: 'place', layer: 'A', piece: 1, fingerprint: baseOrigin },
    { index: 2, participant: 'tester', kind: 'review', layer: 'A', piece: 1, fingerprint: baseOrigin },
    { index: 3, participant: 'tester', kind: 'place', layer: 'B', piece: 11, fingerprint: decorOrigin },
    { index: 4, participant: 'tester', kind: 'review', layer: 'B', piece: 11, fingerprint: decorOrigin },
  ];
}

/** B/11 在新实际变化上的独立复检通过单（复检员不同于试贴员）。 */
export function restoredDecorNote(actions: Tryout[], inspector = 'inspector-li'): InspectionNote {
  const review = actions.find(row => row.layer === 'B' && row.piece === 11 && row.kind === 'review')!;
  return {
    id: 'recheck-b11-chg1',
    piece: 11,
    layer: 'B',
    lotFingerprint: review.fingerprint,
    inspector,
    observation: 'accept',
    comment: '',
    checkedIndex: review.index,
  };
}
