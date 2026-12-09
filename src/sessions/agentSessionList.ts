import type { WebviewSessionItem } from '../webviewProtocol/types';
import { listSbxSessions, type SbxSessionScope } from './piSessionList';
import type { SessionListLoadMetrics } from './types';

export type AgentSessionBackend = 'pi' | 'sbx';

export type ListAgentSessionsOptions = SbxSessionScope & {
  backend: AgentSessionBackend;
  cwd?: string;
  currentSessionFile?: string;
  sessionMetadataCacheFile?: string;
  onProgress?: (sessions: WebviewSessionItem[]) => void;
  onMetrics?: (metrics: SessionListLoadMetrics) => void;
  previousSessions?: readonly WebviewSessionItem[];
};

export function listAgentSessions(options: ListAgentSessionsOptions): Promise<WebviewSessionItem[]> {
  return listSbxSessions(options);
}
