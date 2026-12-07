/** Default node executors, wired onto a kernel instance. */

import type { RunKernel } from '../engine.js';
import { executeAgentNode } from './agent.js';
import { executeCouncilNode } from './council.js';
import { executeFanoutNode, makeFanoutExecutor } from './fanout.js';
import { executeGoalNode } from './goal.js';
import { executeHumanGateNode } from './human-gate.js';
import { executeMapNode } from './map.js';
import { executeRouterNode } from './router.js';
import { executeSwarmNode } from './swarm.js';
import { executeVerifierNode } from './verifier.js';
import { makeSubflowExecutor, type WorkflowResolver } from './subflow.js';

export {
  executeAgentNode,
  executeCouncilNode,
  executeFanoutNode,
  executeGoalNode,
  executeHumanGateNode,
  executeMapNode,
  executeRouterNode,
  executeSwarmNode,
  executeVerifierNode,
};
export { makeSubflowExecutor, makeFanoutExecutor, type WorkflowResolver };

export function registerDefaultExecutors(kernel: RunKernel, resolve?: WorkflowResolver): RunKernel {
  kernel.setExecutor('agent', executeAgentNode);
  kernel.setExecutor('fanout', makeFanoutExecutor(kernel));
  kernel.setExecutor('council', executeCouncilNode);
  kernel.setExecutor('goal', executeGoalNode);
  kernel.setExecutor('verifier', executeVerifierNode);
  kernel.setExecutor('human_gate', executeHumanGateNode);
  kernel.setExecutor('map', executeMapNode);
  kernel.setExecutor('swarm', executeSwarmNode);
  kernel.setExecutor('router', executeRouterNode);
  kernel.setExecutor('subflow', makeSubflowExecutor(kernel, resolve));
  return kernel;
}
