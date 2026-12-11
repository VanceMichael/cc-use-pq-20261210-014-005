import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { issueReceipt, reopenReceipt } from '../src/archive/kit-receipt.js';
import { issueSuspensionDecision, openSuspensionDecision } from '../src/archive/rework-decision.js';
import {
  buildReworkDelta, exportReworkHandover, openReworkHandover, selectScopeMaterials,
} from '../src/archive/rework-handover.js';
import { impactScope, partKey, reworkTasks } from '../src/desk/rework-scope.js';
import { resolveInspections } from '../src/desk/reinspection.js';
import { packLot, openLot } from '../src/archive/delivery-lot.js';
import { packSheet } from '../src/sheet.js';
import { dispatch } from '../src/main.js';
import {
  CHANGE_ID, DECISION_ID, HANDOVER_ID, OTHER_STATION, REWORK_DATE, RESTORE_ROUND_ID,
  SCHOOL_ORIGIN, initialNotes, restoreOneDecorationActions,
  restoredDecorNote, schoolBoard, schoolLog, schoolMaterials, unrelatedBatch,
  replacementBase,
} from './rework-material.js';
import type { Envelope } from '../src/desk/intake.js';

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function buildSchool() {
  const materials = schoolMaterials();
  const operations = schoolLog(materials);
  const proof = issueReceipt(schoolBoard, materials, 'tester', operations);
  const receipt = reopenReceipt(proof);
  const notes = initialNotes(operations);
  const view = resolveInspections(receipt.intake, receipt.plan, receipt.outcome, notes);
  const decision = issueSuspensionDecision({
    decisionId: DECISION_ID,
    date: REWORK_DATE,
    issuedBy: 'inspector-chen',
    origin: SCHOOL_ORIGIN,
    reason: '单独复检发现 A/1 底件开裂，暂停其依赖链并安排返工',
    receipt: proof,
    notes,
    targets: [{ layer: 'A', piece: 1 }],
    rooms: [
      { room: 'north-hall', regions: [{ x: 0, y: 0, width: 30, height: 24 }] },
      { room: 'south-hall', regions: [{ x: 30, y: 0, width: 34, height: 48 }] },
    ],
  });
  const decisionRead = openSuspensionDecision(decision);
  const newBase = replacementBase();
  const decorA = materials[1]!;
  const actions = restoreOneDecorationActions(newBase, decorA);
  const recheckNote = restoredDecorNote(actions);
  const handoverInput = {
    handoverId: HANDOVER_ID,
    date: REWORK_DATE,
    origin: SCHOOL_ORIGIN,
    destination: OTHER_STATION,
    decision,
    changes: [{
      changeId: CHANGE_ID,
      date: REWORK_DATE,
      layer: 'A' as const,
      piece: 1,
      reason: '更换同编号底件，修正开裂与定位',
      serial: newBase.serial,
      claimedEdition: schoolBoard.edition,
      raw: newBase.raw,
      beforeFingerprint: sha256(materials[0]!.raw),
    }],
    rounds: [{
      roundId: RESTORE_ROUND_ID,
      changeId: CHANGE_ID,
      participant: 'tester',
      actions,
      notes: [recheckNote],
    }],
  };
  return { materials, operations, proof, receipt, notes, view, decision, decisionRead, newBase, decorA, actions, recheckNote, handoverInput };
}

test('底件扣留只暂停依赖闭包：两件装饰受限，无关展区链保持开放', () => {
  const { receipt, view } = buildSchool();
  assert.equal(view.rows.find(r => r.layer === 'A' && r.piece === 1)?.status, 'held');
  assert.match(view.rows.find(r => r.layer === 'A' && r.piece === 1)?.problems[0] ?? '', /开裂/);
  // 原始复检报告里 B/11、B/12 虽有放行单，但暂停范围必须按支撑闭包传播
  assert.equal(view.rows.find(r => r.layer === 'B' && r.piece === 11)?.status, 'cleared');

  const scope = impactScope(receipt.plan, [{ layer: 'A', piece: 1 }]);
  assert.deepEqual(scope.closure.map(partKey), ['A/1', 'B/11', 'B/12']);
  assert.deepEqual(scope.open.map(partKey), ['A/2', 'B/13', 'C/31']);
  assert.deepEqual(scope.nodes.map(n => [partKey(n), n.depth, n.via ? partKey(n.via) : null]), [
    ['A/1', 0, null],
    ['B/11', 1, 'A/1'],
    ['B/12', 1, 'A/1'],
  ]);

  const withRooms = impactScope(receipt.plan, [{ layer: 'A', piece: 1 }], [
    { room: 'north-hall', regions: [{ x: 0, y: 0, width: 30, height: 24 }] },
    { room: 'south-hall', regions: [{ x: 30, y: 0, width: 34, height: 48 }] },
  ]);
  const north = withRooms.rooms.find(r => r.room === 'north-hall')!;
  const south = withRooms.rooms.find(r => r.room === 'south-hall')!;
  assert.equal(north.affected, true);
  assert.deepEqual(north.parts.map(partKey), ['A/1', 'B/11', 'B/12']);
  assert.equal(south.affected, false);
  assert.deepEqual(south.parts, []);

  // 暂停范围直接翻译成返工工单：底件更换，两件装饰在新底件上重新确认
  assert.deepEqual(reworkTasks(scope).map(task => [partKey(task), task.kind]), [
    ['A/1', 'replace-held-base'],
    ['B/11', 'reconfirm-dependency'],
    ['B/12', 'reconfirm-dependency'],
  ]);
});

test('已交付的暂停决定可离线回读当时的决定，返工后内容不变且防篡改', () => {
  const { decision, decisionRead, proof, receipt } = buildSchool();
  const again = openSuspensionDecision(decision);
  assert.equal(again.fingerprint, decisionRead.fingerprint);
  assert.equal(again.document.decisionId, DECISION_ID);
  assert.equal(again.document.date, REWORK_DATE);
  assert.deepEqual(again.document.targets, [{ layer: 'A', piece: 1 }]);
  assert.deepEqual(again.scope.closure.map(partKey), ['A/1', 'B/11', 'B/12']);
  assert.equal(again.document.basis[0]?.noteId, 'hold-base-a1');
  assert.match(again.document.basis[0]?.comment ?? '', /开裂/);
  // 决定内封存的旧凭据仍复算出当时的完整试贴结论
  assert.equal(again.receipt.receipt, receipt.receipt);
  assert.equal(again.receipt.receipt, reopenReceipt(proof).receipt);
  assert.equal(again.receipt.outcome.confirmed, true);

  const tampered = Buffer.from(decision);
  tampered[20] ^= 0x01;
  assert.throws(() => openSuspensionDecision(tampered), /摘要不符/);
  assert.throws(() => openSuspensionDecision(decision.subarray(0, -1)), /摘要不符/);
});

test('另一展台仅凭交接包离线证明：一件装饰恢复资格，新底件与另一件装饰仍须复检', () => {
  const { handoverInput, newBase } = buildSchool();
  const raw = exportReworkHandover(handoverInput);
  const report = openReworkHandover(raw, OTHER_STATION);

  assert.equal(report.kind, 'rework-handover');
  assert.equal(report.destination, OTHER_STATION);
  assert.equal(report.handoverId, HANDOVER_ID);
  assert.match(report.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(report.delta.count, 1);
  assert.deepEqual(report.delta.records.map(r => r.serial), [newBase.serial]);

  const status = new Map(report.parts.map(p => [partKey(p), p]));
  const a1 = status.get('A/1')!;
  const b11 = status.get('B/11')!;
  const b12 = status.get('B/12')!;
  const a2 = status.get('A/2')!;
  const b13 = status.get('B/13')!;
  const c31 = status.get('C/31')!;

  assert.equal(a1.eligible, false);
  assert.equal(a1.state, 'pending');
  assert.match(a1.reasons[0] ?? '', /实际变化/);
  assert.equal(b11.eligible, true);
  assert.equal(b11.state, 'restored');
  assert.equal(b11.basis?.generation, 'rework');
  assert.equal(b11.basis?.changeId, CHANGE_ID);
  assert.equal(b11.basis?.roundId, RESTORE_ROUND_ID);
  assert.equal(b11.basis?.noteId, 'recheck-b11-chg1');
  assert.equal(b11.basis?.inspector, 'inspector-li');
  assert.equal(b12.eligible, false);
  assert.equal(b12.state, 'pending');
  assert.match(b12.reasons[0] ?? '', /A\/1/);

  for (const [key, row] of [['A/2', a2], ['B/13', b13], ['C/31', c31]] as const) {
    assert.equal(row.eligible, true, key);
    assert.equal(row.state, 'cleared', key);
    assert.equal(row.basis?.generation, 'original', key);
    assert.equal(row.basis?.changeId, null, key);
  }
  assert.deepEqual(report.eligible.map(partKey), ['A/2', 'B/11', 'B/13', 'C/31']);
  assert.deepEqual(report.pending.map(partKey), ['A/1', 'B/12']);

  const round = report.rounds[0]!;
  assert.equal(round.changeId, CHANGE_ID);
  assert.equal(round.accepted, 4);
  assert.equal(round.refused, 0);
  assert.deepEqual(round.clearances.map(c => [c.key, c.basis.changeId]), [['B/11', CHANGE_ID]]);

  // 同编号 1 但已是不同实际变化：接收台可凭两个摘要与 changeId 区分
  const change = report.changes[0]!;
  assert.equal(change.piece, 1);
  assert.notEqual(change.beforeFingerprint, change.afterFingerprint);
  assert.notEqual(change.pieceRowBefore, change.pieceRowAfter);
  assert.equal(change.contentChanged, true);
  assert.equal(change.afterFingerprint, sha256(newBase.raw));
  assert.equal(openReworkHandover(raw).digest, report.digest);

  assert.throws(() => openReworkHandover(raw, 'wrong-station'), /不属于接收点/);
  assert.throws(() => openReworkHandover(Buffer.concat([raw, Buffer.from([0])])), /摘要/);
});

test('复检依据必须属于声明的实际变化：旧轮次单据和旧底件锚点都不能通过', () => {
  const school = buildSchool();
  const { handoverInput, operations, actions } = school;

  // 把 B/11 在旧轮次上的复检单塞进新轮次（checkedIndex 6 在新动作序列中不存在）
  const oldNote = [...school.notes].find(n => n.id === 'check-6')!;
  const withOldNote = {
    ...handoverInput,
    rounds: [{ ...handoverInput.rounds[0]!, notes: [school.recheckNote, oldNote] }],
  };
  assert.throws(() => exportReworkHandover(withOldNote), /无法关联本次变化/);

  // 新轮次的底件放置动作仍引用旧底件摘要：当前方案只接受新变化原件，锚点不成立
  const staleAnchorActions = actions.map(row =>
    row.layer === 'A' && row.piece === 1 ? { ...row, fingerprint: sha256(school.materials[0]!.raw) } : row);
  const withStaleAnchor = {
    ...handoverInput,
    rounds: [{ ...handoverInput.rounds[0]!, actions: staleAnchorActions }],
  };
  assert.throws(() => exportReworkHandover(withStaleAnchor), /没有锚定到实际变化/);

  // 变化目标不在暂停闭包内时拒绝交接
  const outOfScope = {
    ...handoverInput,
    changes: [{
      ...handoverInput.changes[0]!,
      piece: 2,
      changeId: 'chg-outer-a2',
      raw: school.materials[0]!.raw,
    }],
  };
  assert.throws(() => exportReworkHandover(outOfScope), /超出本次暂停影响范围/);
});

test('增加大批无关展件不改变返工交接体积，增量资料随影响范围选取', () => {
  const school = buildSchool();
  const baseline = exportReworkHandover(school.handoverInput);

  const extra = unrelatedBatch(8, 500);
  assert.ok(extra.reduce((n, e) => n + e.raw.length, 0) > 40_000);
  const withBatch = exportReworkHandover({ ...school.handoverInput, materials: extra });
  assert.equal(withBatch.length, baseline.length);
  assert.ok(withBatch.equals(baseline));
  const report = openReworkHandover(withBatch);
  assert.deepEqual(report.pending.map(partKey), ['A/1', 'B/12']);
  assert.equal(report.delta.count, 1);

  // 独立增量箱：候选含新底件与整批无关展件，装箱结果只有受影响的新底件
  const delta = buildReworkDelta(school.decisionRead, [school.newBase, ...extra]);
  const lot = openLot(delta.raw);
  assert.deepEqual(lot.records.map(r => r.serial), ['base-rework']);
  assert.equal(delta.raw.equals(packLot([school.newBase])), true);

  // 影响范围不同，选取的新增资料随之不同
  const scopeA1 = impactScope(school.receipt.plan, [{ layer: 'A', piece: 1 }]);
  const scopeA2 = impactScope(school.receipt.plan, [{ layer: 'A', piece: 2 }]);
  const a1OnlySheet: Envelope = {
    serial: 'a1-only', claimedLayer: 'A', claimedEdition: schoolBoard.edition,
    raw: packSheet({
      edition: schoolBoard.edition, layer: 'A', pieces: [
        { id: 1, x: 4, y: 4, width: 20, height: 16, under: 0 },
      ],
    }),
  };
  const a2OnlySheet: Envelope = {
    serial: 'a2-only', claimedLayer: 'A', claimedEdition: schoolBoard.edition,
    raw: packSheet({
      edition: schoolBoard.edition, layer: 'A', pieces: [
        { id: 2, x: 36, y: 4, width: 20, height: 16, under: 0 },
      ],
    }),
  };
  const candidates = [a1OnlySheet, a2OnlySheet, ...extra];
  assert.deepEqual(selectScopeMaterials(scopeA1, candidates).map(e => e.serial), ['a1-only']);
  assert.deepEqual(selectScopeMaterials(scopeA2, candidates).map(e => e.serial), ['a2-only']);
  // A/2 的闭包还包含 B/13、C/31；若候选中出现 B/13 所在层新件也会被选中
  const b13Sheet: Envelope = {
    serial: 'b13-new', claimedLayer: 'B', claimedEdition: schoolBoard.edition,
    raw: packSheet({
      edition: schoolBoard.edition, layer: 'B', pieces: [
        { id: 13, x: 38, y: 6, width: 10, height: 10, under: 2 },
      ],
    }),
  };
  assert.deepEqual(selectScopeMaterials(scopeA2, [b13Sheet]).map(e => e.serial), ['b13-new']);
  assert.deepEqual(selectScopeMaterials(scopeA1, [b13Sheet]), []);
});

test('命令行入口走完 暂停决定 -> 范围增量 -> 返工交接 -> 另一展台离线接收', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pq-rework-'));
  try {
    const materials = schoolMaterials();
    const operations = schoolLog(materials);
    const proof = issueReceipt(schoolBoard, materials, 'tester', operations);
    const notes = initialNotes(operations);
    const newBase = replacementBase();
    const actions = restoreOneDecorationActions(newBase, materials[1]!);
    const note = restoredDecorNote(actions);
    const extra = unrelatedBatch(3, 24);

    const paths = {
      receipt: join(dir, 'receipt.kr'),
      notes: join(dir, 'notes.json'),
      meta: join(dir, 'decision-meta.json'),
      decision: join(dir, 'decision.rsd'),
      newBase: join(dir, 'base-rework.skt'),
      actions: join(dir, 'round-actions.json'),
      roundNotes: join(dir, 'round-notes.json'),
      descriptor: join(dir, 'handover.json'),
      handover: join(dir, 'handover.rwh'),
      materialsList: join(dir, 'materials.json'),
      delta: join(dir, 'delta.skl'),
    };
    await writeFile(paths.receipt, proof);
    await writeFile(paths.notes, JSON.stringify(notes));
    await writeFile(paths.meta, JSON.stringify({
      decisionId: DECISION_ID, date: REWORK_DATE, issuedBy: 'inspector-chen',
      origin: SCHOOL_ORIGIN, reason: '底件开裂局部暂停',
    }));
    await writeFile(paths.newBase, newBase.raw);
    await writeFile(paths.actions, JSON.stringify(actions));
    await writeFile(paths.roundNotes, JSON.stringify([note]));
    await writeFile(paths.descriptor, JSON.stringify({
      handoverId: HANDOVER_ID, date: REWORK_DATE, origin: SCHOOL_ORIGIN, destination: OTHER_STATION,
      decision: paths.decision,
      changes: [{
        changeId: CHANGE_ID, date: REWORK_DATE, layer: 'A', piece: 1,
        reason: '更换同编号底件', serial: newBase.serial, claimedEdition: schoolBoard.edition,
        file: paths.newBase,
      }],
      rounds: [{
        roundId: RESTORE_ROUND_ID, changeId: CHANGE_ID, participant: 'tester',
        actionsFile: paths.actions, notesFile: paths.roundNotes,
      }],
      materials: [
        { serial: newBase.serial, claimedLayer: 'A', claimedEdition: schoolBoard.edition, file: paths.newBase },
        ...extra.map((envelope, i) => ({
          serial: envelope.serial, claimedLayer: envelope.claimedLayer,
          claimedEdition: envelope.claimedEdition, file: join(dir, `extra-${i}.skt`),
        })),
      ],
    }));
    await Promise.all(extra.map((envelope, i) => writeFile(join(dir, `extra-${i}.skt`), envelope.raw)));
    await writeFile(paths.materialsList, JSON.stringify([
      { serial: newBase.serial, claimedLayer: 'A', claimedEdition: schoolBoard.edition, file: paths.newBase },
      ...extra.map((envelope, i) => ({
        serial: envelope.serial, claimedLayer: envelope.claimedLayer,
        claimedEdition: envelope.claimedEdition, file: join(dir, `extra-${i}.skt`),
      })),
    ]));

    const suspended = await dispatch('suspend', [paths.receipt, paths.notes, paths.decision, paths.meta]) as { decisionId: string };
    assert.equal(suspended.decisionId, DECISION_ID);
    const decisionView = await dispatch('verify-decision', [paths.decision]) as unknown as {
      closure: Array<{ layer: 'A' | 'B' | 'C'; piece: number }>;
      tasks: Array<{ layer: 'A' | 'B' | 'C'; piece: number; kind: string }>;
    };
    assert.deepEqual(decisionView.closure.map(partKey), ['A/1', 'B/11', 'B/12']);
    assert.deepEqual(decisionView.tasks.map(t => [partKey(t), t.kind]), [
      ['A/1', 'replace-held-base'], ['B/11', 'reconfirm-dependency'], ['B/12', 'reconfirm-dependency'],
    ]);

    const deltaResult = await dispatch('rework-delta', [paths.decision, paths.materialsList, paths.delta]) as { entries: { serial: string }[] };
    assert.deepEqual(deltaResult.entries.map(e => e.serial), ['base-rework']);
    const lotView = await dispatch('lot', [paths.delta]) as { entries: { serial: string; state: string }[] };
    assert.deepEqual(lotView.entries.map(e => [e.serial, e.state]), [['base-rework', 'complete']]);

    const sent = await dispatch('send-rework', [paths.descriptor, paths.handover]) as { bytes: number };
    assert.ok(sent.bytes > 0);
    const received = await dispatch('receive-rework', [paths.handover, OTHER_STATION]) as ReturnType<typeof openReworkHandover>;
    assert.deepEqual(received.eligible.map(partKey), ['A/2', 'B/11', 'B/13', 'C/31']);
    assert.deepEqual(received.pending.map(partKey), ['A/1', 'B/12']);
    const b11 = received.parts.find(p => p.layer === 'B' && p.piece === 11)!;
    assert.equal(b11.basis?.changeId, CHANGE_ID);

    // 交接包可从任意目录单独读取：删除全部中间资料后仍能离线回读
    await rm(paths.receipt);
    await rm(paths.notes);
    await rm(paths.decision);
    await rm(paths.newBase);
    const standalone = await dispatch('receive-rework', [paths.handover]) as ReturnType<typeof openReworkHandover>;
    assert.deepEqual(standalone.pending.map(partKey), ['A/1', 'B/12']);
    const pkg = await readFile(paths.handover);
    assert.equal(openReworkHandover(pkg).fingerprint, standalone.fingerprint);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
