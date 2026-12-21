const baseTools = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
const memoryTools = ['ctx_search', 'ctx_memory', 'ctx_note', 'ctx_expand'];
const profiles = {
  'bare-v1': { tools: baseTools },
  'magic-memory-v1': { tools: [...baseTools, ...memoryTools], magic: true },
  'magic-astra-v1': {
    tools: [...baseTools, ...memoryTools, 'ctx_reduce'], magic: true, historian: 'gpt-6.3-astra',
  },
};

export function piCatalogFromImage(metadata) {
  const match = /^(sha256:[a-f0-9]{64}) v1:(\d+\.\d+\.\d+):(\d+\.\d+\.\d+)$/.exec(metadata.trim());
  if (!match) return undefined;
  const [, imageId, piVersion, magicVersion] = match;
  return { imageId, piVersion, magicVersion, profiles: Object.keys(profiles) };
}

export function piProfile(id, model) {
  const profile = typeof id === 'string' && Object.hasOwn(profiles, id) && profiles[id];
  if (!profile || (profile.historian && profile.historian !== model)) {
    throw new Error('Unknown Pi profile or incompatible model.');
  }
  return profile;
}
