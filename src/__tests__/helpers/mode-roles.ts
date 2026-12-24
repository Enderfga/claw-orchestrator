/** The role a session name stands for: a node id, a map item, a fan-out agent or a verifier's judge. */
export function roleOf(session: string): { role: string; item?: number } {
  // Without the run id: one whose random part is all letters (`dabcde`) read as part of the node's name.
  const name = session.replace(/^wf-[0-9a-z]+-[0-9a-f]{6}(?=-)/, '');
  const judge = /-(judge-\d+)$/.exec(name);
  if (judge && /-select-v\d+a\d+-judge-\d+$/.test(name)) return { role: `select.${judge[1]}` };
  const item = /-([a-z]+(?:-\d+)?)-v\d+a\d+-(\d+)$/.exec(name);
  if (item) return { role: item[1], item: Number(item[2]) };
  const step = /-([a-z]+(?:-[a-z0-9]+)?)-v\d+a\d+$/.exec(name);
  if (step) return { role: step[1] };
  const kept = /-((?:improve|integrate)(?:-\d+)?)(?:-a\d+)?$/.exec(name);
  if (kept) return { role: kept[1] };
  const agent = /-((?:candidate-\d+)|correctness|security|performance|tests|maintainability)$/.exec(name);
  if (agent) return { role: agent[1] };
  return { role: name };
}
