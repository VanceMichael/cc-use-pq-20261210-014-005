import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { issueReceipt, reopenReceipt } from '../src/archive/kit-receipt.js';
import { issueSuspensionDecision, openSuspensionDecision } from '../src/archive/rework-decision.js';
import { exportReworkHandover, openReworkHandover } from '../src/archive/rework-handover.js';
import { impactScope, partKey } from '../src/desk/rework-scope.js';
import { resolveInspections } from '../src/desk/reinspection.js';
import {
  CHANGE_ID, DECISION_ID, HANDOVER_ID, OTHER_STATION, REWORK_DATE, RESTORE_ROUND_ID,
  SCHOOL_ORIGIN, initialNotes, restoreOneDecorationActions, restoredDecorNote,
  schoolBoard, schoolLog, schoolMaterials, replacementBase, unrelatedBatch,
} from '../tests/rework-material.js';

function sha256(buffer: Buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// 1) 学校已完成试贴并签发完整凭据；独立复检发现底件 A/1 不适合展出。
const materials = schoolMaterials();
const operations = schoolLog(materials);
const receiptBytes = issueReceipt(schoolBoard, materials, 'tester', operations);
const notes = initialNotes(operations);
const opened = reopenReceipt(receiptBytes);
const initialView = resolveInspections(opened.intake, opened.plan, opened.outcome, notes);
assert.equal(initialView.rows.find(r => r.layer === 'A' && r.piece === 1)?.status, 'held');

// 2) 只暂停支撑闭包：A/1 与两件装饰 B/11、B/12；无关展区 A/2-B/13-C/31 不停。
const scope = impactScope(opened.plan, [{ layer: 'A', piece: 1 }]);
assert.deepEqual(scope.closure.map(partKey), ['A/1', 'B/11', 'B/12']);
assert.deepEqual(scope.open.map(partKey), ['A/2', 'B/13', 'C/31']);

// 3) 出具局部暂停决定凭据（RSD1），它封存当时的旧凭据、复检单与范围。
const decisionBytes = issueSuspensionDecision({
  decisionId: DECISION_ID, date: REWORK_DATE, issuedBy: 'inspector-chen',
  origin: SCHOOL_ORIGIN, reason: '底件开裂，仅暂停 A/1 支撑依赖链并安排返工',
  receipt: receiptBytes, notes, targets: [{ layer: 'A', piece: 1 }],
});
const decisionRead = openSuspensionDecision(decisionBytes);

// 4) 返工换上同编号（id=1）的新底件，字节摘要与部件行摘要都是新的实际变化。
const newBase = replacementBase();
assert.notEqual(sha256(materials[0]!.raw), sha256(newBase.raw));
const actions = restoreOneDecorationActions(newBase, materials[1]!);
const recheckNote = restoredDecorNote(actions);

// 5) 只恢复 B/11 一件装饰：它在新变化上完成试贴与独立复检；B/12 没有新确认。
const handoverBytes = exportReworkHandover({
  handoverId: HANDOVER_ID, date: REWORK_DATE, origin: SCHOOL_ORIGIN, destination: OTHER_STATION,
  decision: decisionBytes,
  changes: [{
    changeId: CHANGE_ID, date: REWORK_DATE, layer: 'A', piece: 1,
    reason: '更换同编号底件', serial: newBase.serial, claimedEdition: schoolBoard.edition,
    raw: newBase.raw, beforeFingerprint: sha256(materials[0]!.raw),
  }],
  rounds: [{ roundId: RESTORE_ROUND_ID, changeId: CHANGE_ID, participant: 'tester', actions, notes: [recheckNote] }],
  // 同期还到了一大批与返工无关的展件；它们不得进入返工交接、不得增加体积。
  materials: unrelatedBatch(8, 500),
});

// 6) 带到另一个展台：接收台只凭包内字节离线复算（无任何外部读取/网络）。
const report = openReworkHandover(handoverBytes, OTHER_STATION);
assert.deepEqual(report.eligible.map(partKey), ['A/2', 'B/11', 'B/13', 'C/31']);
assert.deepEqual(report.pending.map(partKey), ['A/1', 'B/12']);
assert.equal(report.parts.find(p => p.layer === 'B' && p.piece === 11)?.basis?.changeId, CHANGE_ID);

// 7) 已交付的决定凭据在返工之后仍可单独回读当时的决定。
const historical = openSuspensionDecision(decisionBytes);
assert.equal(historical.document.decisionId, DECISION_ID);
assert.equal(historical.document.basis[0]?.noteId, 'hold-base-a1');
assert.equal(historical.receipt.receipt, opened.receipt);

console.log(JSON.stringify({
  scenario: 'pq-20261210-014-005 局部暂停与返工交接',
  heldClosure: scope.closure.map(partKey),
  unaffectedOpen: scope.open.map(partKey),
  decision: { id: decisionRead.document.decisionId, fingerprint: decisionRead.fingerprint, bytes: decisionBytes.length },
  actualChange: {
    changeId: CHANGE_ID,
    reusedPieceNumber: 1,
    before: report.changes[0]!.beforeFingerprint.slice(0, 16),
    after: report.changes[0]!.afterFingerprint.slice(0, 16),
  },
  handover: { id: report.handoverId, destination: report.destination, fingerprint: report.fingerprint, bytes: report.bytes,
    deltaEntries: report.delta.records.map(r => r.serial) },
  eligibleAtOtherStand: report.eligible.map(partKey),
  stillReinspecting: report.pending.map(partKey),
  historicalDecisionReadback: historical.fingerprint === decisionRead.fingerprint,
}, null, 2));
