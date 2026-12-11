/**
 * 局部返工工作流的统一库入口（别名门面）。
 * 实现分别在 rework-scope.ts（影响闭包/返工任务）与 rework-state.ts（变化身份/状态复算）。
 */
export * from './rework-scope.js';
export * from './rework-state.js';

export { impactScope as computeImpactScope } from './rework-scope.js';
export { dependencyClosure as computeDependencyClosure } from './rework-scope.js';
export { reworkTasks as planReworkTasks } from './rework-scope.js';
export { evaluateReworkState as evaluateRework } from './rework-state.js';
export { prepareChanges as verifyReworkChanges } from './rework-state.js';
