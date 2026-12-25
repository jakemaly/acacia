const prefix = 'mcp__minecraft__';
const core = new Set(['run_objective', 'view_status', 'view_blocks', 'view_frontier', 'wait_for_action', 'cancel_foreground_action']);
const privateTools = new Set(['read_recent_events', 'note_read', 'note_save']);
const scope = (name, description, properties, required, execute) => ({
  name: `${prefix}${name}`, label: name, description,
  parameters: { type: 'object', additionalProperties: false, properties, required }, execute,
});
const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], isError });
const string = { type: 'string' };

export function harnessTools(tools, ledger) {
  if (!ledger) return tools;
  const fallback = new Map(tools.filter(tool => !core.has(tool.label) && !privateTools.has(tool.label))
    .map(tool => [tool.label, tool]));
  const skillNames = [...fallback.keys()].sort();
  function unknownSkill(skill) {
    const words = new Set(String(skill).toLowerCase().split(/[^a-z0-9]+/));
    const matches = skillNames.filter(name => name.split('_').some(word => words.has(word)));
    const names = matches.length ? matches : skillNames;
    return text(`Unknown fallback skill. Use discover_skill with an exact name to read its arguments.\n${names.join(', ')}`, true);
  }
  return [
    ...tools.filter(tool => core.has(tool.label)),
    scope('inspect_objectives', 'Read recorded objective states and identifiers. Use live status to verify the current world.', {}, [],
      async () => text(ledger.summary() || 'No objectives recorded yet.')),
    scope('discover_skill', 'Look up a lower-level Minecraft skill for a blocked goal. Omit skill or leave it blank to list available skills, or specify its name to get the argument schema.',
      { skill: string }, [], async (_id, { skill }) => {
        const name = skill?.trim();
        if (!name) return text(skillNames.join(', '));
        const tool = fallback.get(name);
        return tool ? text(JSON.stringify({ skill: name, description: tool.description, arguments: tool.parameters }))
          : unknownSkill(name);
      }),
    scope('use_skill', 'Use a discovered lower-level Minecraft skill. Provide the ordinary arguments from its schema. Foreground skills still use the same action owner.',
      { skill: string, arguments: { type: 'object', additionalProperties: true }, rationale: string }, ['skill', 'arguments', 'rationale'],
      async (id, { skill, arguments: args, rationale }, signal) => {
        const tool = fallback.get(skill);
        if (!tool) return unknownSkill(skill);
        if (!args || typeof args !== 'object' || Array.isArray(args)) return text('Skill arguments must be an object.', true);
        const input = { ...args, ...(Object.hasOwn(tool.parameters.properties ?? {}, 'rationale') && { rationale }) };
        const unknown = Object.keys(input).filter(key => !Object.hasOwn(tool.parameters.properties ?? {}, key));
        const missing = (tool.parameters.required ?? []).filter(key => !Object.hasOwn(input, key));
        if (unknown.length || missing.length) {
          return text(`Arguments do not match ${skill}. ${unknown.length ? `Unknown fields: ${unknown.join(', ')}. ` : ''}${missing.length ? `Missing fields: ${missing.join(', ')}.` : ''}`, true);
        }
        return tool.execute(id, input, signal);
      }),
  ];
}
