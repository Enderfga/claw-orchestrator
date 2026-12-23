import type { UltraappStore } from '../../ultraapp/store.js';

/** Fill a run's spec with everything a build asks for. */
export async function completeSpec(store: UltraappStore, runId: string, name = 'demo'): Promise<void> {
  const spec = await store.readSpec(runId);
  spec.meta = { name, title: 'Demo', description: 'demo app' };
  spec.inputs = [{ name: 'doc', type: 'text', required: true, description: 'x' }];
  spec.outputs = [{ name: 'out', type: 'text', description: 'y' }];
  spec.pipeline.steps = [
    {
      id: 's1',
      description: 'noop',
      inputs: ['inputs.doc'],
      outputs: ['out'],
      hints: {},
      validates: { outputType: 'text' },
    },
  ];
  await store.writeSpec(runId, spec);
}
