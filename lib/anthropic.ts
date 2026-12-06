import Anthropic from '@anthropic-ai/sdk';

/** 기본 모델. ANTHROPIC_MODEL 환경 변수로 바꿀 수 있다. */
export const DEFAULT_MODEL = 'claude-haiku-5-5';

export function getModel(): string {
  return process.env.ANTHROPIC_MODEL?.trim() || DEFAULT_MODEL;
}

/** ANTHROPIC_API_KEY가 없으면 null. */
export function createAnthropicClient(): Anthropic | null {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || apiKey === 'your_api_key') return null;
  return new Anthropic({ apiKey });
}

/** 사용자에게 보여줄 수 있는 짧은 오류 문구로 바꾼다. */
export function describeAnthropicError(error: unknown): string {
  if (error instanceof Anthropic.AuthenticationError) return 'ANTHROPIC_API_KEY가 올바르지 않아요.';
  if (error instanceof Anthropic.RateLimitError) return '요청이 많아요. 잠시 후 다시 시도해주세요.';
  if (error instanceof Anthropic.APIConnectionTimeoutError) return 'AI 응답 시간이 초과됐어요.';
  if (error instanceof Anthropic.APIError) return `AI 호출 실패 (status ${error.status ?? 'none'})`;
  return error instanceof Error ? error.message : String(error);
}
