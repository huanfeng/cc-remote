import { currentHost } from '@/lib/hosts';
import { DESKTOP } from '@/platform/desktop';
import { selectionHash, type Selection } from '@/store/app';
import { sessionPermalink } from '@/domain/conversationLinks';

export function browserSessionBase(): string {
  return currentHost?.url || (DESKTOP ? '' : window.location.href);
}

export function browserSessionUrl(selection: NonNullable<Selection>): string | undefined {
  return sessionPermalink(browserSessionBase(), selectionHash(selection));
}
