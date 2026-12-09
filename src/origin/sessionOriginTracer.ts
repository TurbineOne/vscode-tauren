import { discoverSbxSessionFiles, type SbxSessionScope } from '../sessions/piSessionList';
import {
  traceOrigin as scanSessionOrigins,
  type TraceOriginInput,
  type TraceOriginMatch
} from '@tauren/shared/sessions/sessionOriginTracer';

export type { TraceOriginInput, TraceOriginMatch } from '@tauren/shared/sessions/sessionOriginTracer';

export type TraceOriginOptions = SbxSessionScope & {
  cwd?: string;
  currentSessionFile?: string;
  sessionFiles?: string[];
};

export async function traceOrigin(
  inputs: TraceOriginInput[],
  options: TraceOriginOptions = {}
): Promise<TraceOriginMatch | undefined> {
  // Preserve the no-discovery fast path for empty or invalid inputs.
  if (!inputs.some((input) => input.path.trim() && (input.kind !== 'selection' || input.text?.trim()))) {
    return undefined;
  }

  return scanSessionOrigins(inputs, await discoverSbxSessionFiles(options, options.sessionFiles));
}
