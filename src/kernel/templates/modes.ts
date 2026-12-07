/**
 * clawo's own version of each mode (`src/modes.ts`), as a workflow: what the
 * mode runner starts on clawo's route. Each builder takes the mode's input and
 * returns a `WorkflowSpec` whose final node writes the mode's answer as its
 * output (text), with structured output where the template has it.
 */

import type { ModeVerb } from '../../modes.js';
import type { AcceptanceContract } from '../../verify/contract.js';
import type { WorkflowSpec } from '../types.js';

export interface ModeTemplateInput {
  task: string;
  cwd: string;
  addDir?: string[];
  /** `'engine[:model]'` or `'acp:<preset>'`, at least one; roles take them in turn. */
  engines: string[];
  n: number;
  rounds: number;
  judges: number;
  contract?: AcceptanceContract;
  worktree: boolean;
  readOnly: boolean;
  timeoutMinutes: number;
  maxBudgetUsd?: number;
  parentSession?: string;
}

/** The templates, by verb; a verb without one has no clawo route. */
export const MODE_TEMPLATES: Readonly<Partial<Record<ModeVerb, (input: ModeTemplateInput) => WorkflowSpec>>> = {};
