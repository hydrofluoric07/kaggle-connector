import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const noticePath = 'THIRD_PARTY_NOTICES.txt';

export function verifyNotices(results, regenerate) {
  const packages = new Map();
  for (const { metafile } of results) {
    for (const { inputs } of Object.values(metafile.outputs)) {
      for (const [input, { bytesInOutput }] of Object.entries(inputs)) {
        if (!bytesInOutput) continue;
        // Use the deepest node_modules segment to handle nested versions.
        const root = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
        if (!root || packages.has(root)) continue;
        const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
        const files = readdirSync(root).filter((file) =>
          /^(license|licence|copying|notice)(\.(txt|md))?$/i.test(file)
        ).sort();
        if (!files.some((f) => !/^notice/i.test(f))) throw new Error('Missing license in ' + root);
        const texts = files.map((file) => {
          const text = readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n').trim();
          if (!text) throw new Error('Empty notice in ' + root);
          return text;
        });
        packages.set(root, [pkg.name + '@' + pkg.version + ' (' + pkg.license + ')', ...texts].join('\n\n'));
      }
    }
  }
  if (!packages.size) throw new Error('No dependencies detected in build metadata');
  const sections = [...new Set(packages.values())].sort();
  const expected = 'Kaggle Connector - Third-party notices\n\n' +
    sections.join('\n\n' + '='.repeat(72) + '\n\n') + '\n';
  if (regenerate) writeFileSync(noticePath, expected, 'utf8');
  if (readFileSync(noticePath, 'utf8').replace(/\r\n/g, '\n') !== expected) {
    throw new Error('Stale ' + noticePath + '. Run npm run notices and review the changes.');
  }
  console.log('Validated third-party notices for ' + sections.length + ' bundled packages.');
}
