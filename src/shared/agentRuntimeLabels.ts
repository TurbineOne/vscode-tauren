export function getAgentRuntimeLabel(_backend?: unknown): string {
  return 'Pi engine';
}

export function getAgentRuntimeWorkingText(backend: unknown, options: { ellipsis?: boolean } = {}): string {
  return `${getAgentRuntimeLabel(backend)} is working${options.ellipsis ? '...' : ''}`;
}
