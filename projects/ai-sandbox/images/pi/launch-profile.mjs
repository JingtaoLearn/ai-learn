import fs from 'node:fs';
import path from 'node:path';
import { piProfile } from './pi-profiles.mjs';

const profile = piProfile(process.env.SANDBOX_PI_PROFILE, process.env.SANDBOX_MODEL);
const args = [
  '--offline', '--no-approve', '--no-extensions', '--no-mcp', '--no-skills',
  '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', profile.tools.join(','),
];

if (profile.magic) {
  const entry = path.join(import.meta.dirname, 'node_modules/@cortexkit/pi-magic-context/dist/index.js');
  fs.accessSync(entry, fs.constants.R_OK);
  const dir = path.join(process.env.HOME, '.config/cortexkit');
  fs.mkdirSync(dir, { recursive: true });
  const config = {
    enabled: true,
    compaction: { enabled: Boolean(profile.historian) },
    historian: profile.historian ? {
      pi: { model: { model: `litellm/${profile.historian}`, thinking_level: 'max' }, fallback_models: [] },
    } : { disable: true },
    dreamer: { disable: true },
    embedding: { provider: 'off' },
    todowrite: { enabled: false },
  };
  fs.writeFileSync(path.join(dir, 'magic-context.jsonc'), JSON.stringify(config), { flag: 'wx' });
  args.push('-e', entry);
}
process.stdout.write(args.join('\n'));
