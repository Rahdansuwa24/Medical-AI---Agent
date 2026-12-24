export function isMockFallbackEnabled(): boolean {
  return process.env.ALLOW_MOCK_FALLBACK === 'true';
}
