// What every transcript item needs from the conversation around it, passed by
// context so memoized items do not re-render when unrelated props change.
import { createContext, useContext } from 'react';
import type { PendingRequest, Provider, Session, TaskInfo } from '@/backend/types';
import type { Interaction } from '@/features/requests/QuestionCard';
import type { FileReference } from '@/features/files/fileReference';

export interface ConversationContextValue {
  tkey: string;
  session: Session;
  native?: Provider;
  mobile: boolean;
  tasks: TaskInfo[];
  /** Pending requests rendered with the call of this seq. */
  requestsByCall: Map<number, PendingRequest>;
  interactions: Map<number, Interaction>;
  streamingSeq?: number;
  /** While the session is busy: seq of the latest user message; that round (and later) cannot be branched yet. */
  liveFromSeq?: number;
  /** Assistant messages that open a turn (they carry the provider label). */
  openers: Set<number>;
  /** Opens a host file in the viewer; undefined for read-only history. */
  openFile?: (path: string, base?: string[], line?: number) => void;
  quote?: (text: string) => void;
  referenceFile?: (file: FileReference) => void;
}

export const ConversationContext = createContext<ConversationContextValue | null>(null);

export function useConversation(): ConversationContextValue {
  const value = useContext(ConversationContext);
  if (!value) throw new Error('useConversation outside ConversationView');
  return value;
}
