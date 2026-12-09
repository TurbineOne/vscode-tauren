export function getAgentRuntimeLabel(): string {
  return 'Pi engine';
}

export function getAgentRuntimeWorkingText(options: { ellipsis?: boolean } = {}): string {
  return `${getAgentRuntimeLabel()} is working${options.ellipsis ? '...' : ''}`;
}
