import { LAYERS, type Layer } from './intake.js';
import type { Assembly, Placement } from './assembly.js';
import type { Rectangle } from './geometry.js';

export interface PartRef {
  layer: Layer;
  piece: number;
}

export interface ImpactNode extends PartRef {
  /** 相对被扣留底件的依赖深度，目标自身为 0 */
  depth: number;
  /** 沿支撑链经过的直接上游部件 */
  via: PartRef | null;
  /** 该部件记录中的 under 编号 */
  under: number;
}

export interface RoomRegion {
  room: string;
  regions: Rectangle[];
}

export interface RoomImpact {
  room: string;
  affected: boolean;
  /** 与受影响部件覆盖相交的区域序号（按传入顺序） */
  regionIndexes: number[];
  parts: PartRef[];
}

export interface ImpactScope {
  edition: number;
  /** 本次扣留直接指向的部件（通常是复检扣留的底件） */
  targets: PartRef[];
  /** 受影响闭包：目标 + 全部沿支撑链依赖它的部件，键为 layer/piece 排序 */
  closure: PartRef[];
  /** 闭包内每个部件的到达路径 */
  nodes: ImpactNode[];
  /** 闭包内的支撑边 child -> parent */
  edges: { child: PartRef; parent: PartRef }[];
  /** 不在闭包内、可继续展示的部件 */
  open: PartRef[];
  rooms: RoomImpact[];
}

export const partKey = (ref: PartRef): string => ref.layer + '/' + ref.piece;

export function parsePartKey(value: string): PartRef {
  const match = /^([ABC])\/(\d{1,5})$/.exec(value);
  if (!match) {
    throw new RangeError('部件引用格式无效：' + value);
  }
  return { layer: match[1] as Layer, piece: Number(match[2]) };
}

export function samePart(a: PartRef, b: PartRef): boolean {
  return a.layer === b.layer && a.piece === b.piece;
}

function compareRef(a: PartRef, b: PartRef): number {
  return a.layer.localeCompare(b.layer, 'en') || a.piece - b.piece;
}

function parentOf(placement: Placement): PartRef | null {
  const level = LAYERS.indexOf(placement.layer);
  if (level <= 0) {
    return null;
  }
  return { layer: LAYERS[level - 1]!, piece: placement.under };
}

function rectanglesOverlap(a: Rectangle, b: Rectangle): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width
    && a.y < b.y + b.height && b.y < a.y + a.height;
}

/**
 * 沿“上层依赖下层支撑”的反向边求依赖闭包：
 * 底件被撤下时，所有（含传递）依赖它的装饰都必须一起暂停，
 * 而支撑链不经过该底件的部件保持原展示资格。
 */
export function dependencyClosure(plan: Assembly, targets: readonly PartRef[]): ImpactScope {
  if (!Array.isArray(targets) || !targets.length) {
    throw new RangeError('局部暂停必须指定至少一个受检部件');
  }
  const byKey = new Map<string, Placement>();
  for (const placement of plan.placements) {
    byKey.set(partKey({ layer: placement.layer, piece: placement.id }), placement);
  }
  const reverse = new Map<string, Placement[]>();
  const edges: ImpactScope['edges'] = [];
  for (const placement of plan.placements) {
    const parent = parentOf(placement);
    if (!parent) {
      continue;
    }
    const parentKey = partKey(parent);
    if (!byKey.has(parentKey)) {
      // 支撑不在已拼装方案中（通常已作为 rejection 记录），不构成可传播的闭包边
      continue;
    }
    edges.push({ child: { layer: placement.layer, piece: placement.id }, parent });
    const list = reverse.get(parentKey) ?? [];
    list.push(placement);
    reverse.set(parentKey, list);
  }

  const targetKeys = new Set<string>();
  for (const target of targets) {
    if (!byKey.has(partKey(target))) {
      throw new RangeError('暂停目标不在可查验的拼装方案中：' + partKey(target));
    }
    targetKeys.add(partKey(target));
  }

  const nodes = new Map<string, ImpactNode>();
  const queue: ImpactNode[] = [];
  for (const target of targets) {
    const placement = byKey.get(partKey(target))!;
    const node: ImpactNode = { ...target, depth: 0, via: null, under: placement.under };
    if (!nodes.has(partKey(target))) {
      nodes.set(partKey(target), node);
      queue.push(node);
    }
  }
  while (queue.length) {
    const current = queue.shift()!;
    const children = reverse.get(partKey(current)) ?? [];
    for (const child of children) {
      const key = partKey({ layer: child.layer, piece: child.id });
      if (nodes.has(key)) {
        continue;
      }
      const node: ImpactNode = {
        layer: child.layer, piece: child.id, depth: current.depth + 1,
        via: { layer: current.layer, piece: current.piece }, under: child.under,
      };
      nodes.set(key, node);
      queue.push(node);
    }
  }

  const closure = [...nodes.values()].map(({ layer, piece }) => ({ layer, piece }))
    .sort(compareRef);
  const closureKeys = new Set(closure.map(partKey));
  const open = plan.placements
    .filter(p => !closureKeys.has(partKey({ layer: p.layer, piece: p.id })))
    .map(p => ({ layer: p.layer, piece: p.id }))
    .sort(compareRef);
  return {
    edition: plan.edition,
    targets: [...targets].sort(compareRef),
    closure,
    nodes: closure.map(ref => nodes.get(partKey(ref))!),
    edges: edges.filter(edge => closureKeys.has(partKey(edge.child))),
    open,
    rooms: [],
  };
}

/** 在依赖闭包基础上，按展区矩形判定哪些展区被波及；未相交的展区保持开放。 */
export function withRooms(scope: ImpactScope, plan: Assembly, rooms: readonly RoomRegion[]): ImpactScope {
  if (!Array.isArray(rooms) || rooms.length > 128) {
    throw new RangeError('展区范围清单无效');
  }
  const closureRects = plan.placements
    .filter(p => scope.closure.some(ref => samePart(ref, { layer: p.layer, piece: p.id })))
    .map(p => ({ x: p.x, y: p.y, width: p.width, height: p.height, ref: { layer: p.layer, piece: p.id } }));
  const seenRooms = new Set<string>();
  const roomImpacts: RoomImpact[] = [];
  for (const room of rooms) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(room.room) || seenRooms.has(room.room)) {
      throw new RangeError('展区标记无效或重复：' + room.room);
    }
    seenRooms.add(room.room);
    const regionIndexes: number[] = [];
    const parts = new Map<string, PartRef>();
    room.regions.forEach((region: Rectangle, index: number) => {
      for (const rect of closureRects) {
        if (rectanglesOverlap(region, rect)) {
          regionIndexes.push(index);
          parts.set(partKey(rect.ref), rect.ref);
        }
      }
    });
    roomImpacts.push({
      room: room.room,
      affected: regionIndexes.length > 0,
      regionIndexes: [...new Set(regionIndexes)].sort((a, b) => a - b),
      parts: [...parts.values()].sort(compareRef),
    });
  }
  return { ...scope, rooms: roomImpacts };
}

export function impactScope(plan: Assembly, targets: readonly PartRef[], rooms?: readonly RoomRegion[]): ImpactScope {
  const scope = dependencyClosure(plan, targets);
  return rooms && rooms.length ? withRooms(scope, plan, rooms) : scope;
}

export function scopeKeys(scope: ImpactScope): Set<string> {
  return new Set(scope.closure.map(partKey));
}

export interface ReworkTask {
  layer: Layer;
  piece: number;
  /** replace-held-base：扣留底件返工更换；rework-held-part：其他被扣留件本身返工；reconfirm-dependency：依赖件在新变化上重新确认 */
  kind: 'replace-held-base' | 'rework-held-part' | 'reconfirm-dependency';
  depth: number;
  instruction: string;
}

/** 把暂停闭包翻译成可派发的返工任务：底件更换、依赖件在新底件上重新复检。 */
export function reworkTasks(scope: ImpactScope): ReworkTask[] {
  return scope.nodes.map(node => {
    if (node.depth === 0 && node.layer === 'A') {
      return {
        layer: node.layer, piece: node.piece, kind: 'replace-held-base' as const, depth: 0,
        instruction: '撤下被扣留的底件，以可沿用旧编号的新部件返工更换，并在新实际变化上完成试贴与独立复检',
      };
    }
    if (node.depth === 0) {
      return {
        layer: node.layer, piece: node.piece, kind: 'rework-held-part' as const, depth: 0,
        instruction: '对被扣留部件安排返工，并在新的实际变化上完成试贴与独立复检',
      };
    }
    return {
      layer: node.layer, piece: node.piece, kind: 'reconfirm-dependency' as const, depth: node.depth,
      instruction: '支撑底件更换后，本件必须在新底件对应的实际变化上重新试贴并取得独立复检合格',
    };
  }).sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.piece - b.piece);
}

// 命名别名。
export const getImpactScope = impactScope;
export const getDependencyClosure = dependencyClosure;
export const buildReworkTasks = reworkTasks;
