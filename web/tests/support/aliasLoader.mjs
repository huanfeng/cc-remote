// Resolves the `@/` alias and extensionless imports of src/*.ts for node --test, and swaps the platform modules
// that need a real browser for the stubs next to it.
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const src = fileURLToPath(new URL('../../src/', import.meta.url));
const stubs = {
  '@/platform/runtime': 'runtimeStub.mjs', '@/platform/mobileBridge': 'mobileBridgeStub.mjs',
  '@/platform/desktop': 'desktopStub.mjs', '@/lib/reloadPrompt': 'reloadPromptStub.mjs',
};

export async function resolve(specifier, context, next) {
  if (stubs[specifier]) {
    const phone = context.parentURL && new URL(context.parentURL).searchParams.get('phone');
    return { url: new URL(stubs[specifier] + (phone ? `?phone=${phone}` : ''), import.meta.url).href, shortCircuit: true };
  }
  // A query on the specifier (?page=2) is kept: it is how a test loads a module afresh.
  const target = specifier.startsWith('@/') ? pathToFileURL(src + specifier.slice(2))
    : specifier.startsWith('.') && context.parentURL?.startsWith('file:') ? new URL(specifier, context.parentURL) : undefined;
  if (target) {
    const direct = fileURLToPath(target);
    for (const candidate of [direct, direct + '.ts', direct + '.tsx', direct + '/index.ts']) {
      if (/\.(ts|tsx)$/.test(candidate) && existsSync(candidate)) return { url: pathToFileURL(candidate).href + target.search, shortCircuit: true };
    }
  }
  return next(specifier, context);
}
