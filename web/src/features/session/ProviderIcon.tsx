import { Bot } from 'lucide-react';
import { cn } from '@/components/lib/utils';
import { providerName, type Provider } from '@/domain/providers';
import claude from '@/assets/engines/claude.svg';
import openai from '@/assets/engines/openai.svg';
import antigravity from '@/assets/engines/antigravity.svg';

// Brand shapes from the CC-Switch project (MIT). Only the silhouette is used: it is painted in the
// surrounding text colour, so every engine has the same tone in light and dark themes and no
// mark is louder than another (OpenAI's is natively black, Claude's orange).
const SHAPES: Record<Provider, string> = { claude, codex: openai, agy: antigravity };

/** A small mark for an engine; the name is its tooltip and accessible label. */
export function ProviderIcon({ provider, className }: { provider: string; className?: string }) {
  const src = SHAPES[provider as Provider];
  if (!src) return <Bot className={cn('size-3.5', className)} role="img" aria-label={provider} />;
  // Quoted: small assets are inlined as data URIs, which contain characters that break a bare url().
  const image = `url("${src}")`;
  return (
    <span role="img" aria-label={providerName(provider as Provider)}
      className={cn('inline-block size-3.5 shrink-0 bg-current opacity-80', className)}
      style={{ maskImage: image, WebkitMaskImage: image, maskPosition: 'center', WebkitMaskPosition: 'center', maskSize: 'contain', WebkitMaskSize: 'contain', maskRepeat: 'no-repeat', WebkitMaskRepeat: 'no-repeat' }} />
  );
}
