import type Anthropic from '@anthropic-ai/sdk';
import type { TasteProfile } from '@/lib/types';
import { buildTasteContext } from '@/lib/taste-context';
import { createAnthropicClient, describeAnthropicError, getModel } from '@/lib/anthropic';

const BASE_SYSTEM_PROMPT = `당신은 PickS의 AI 쇼핑 큐레이터입니다. 소비자 중심으로 상품 비교, 가격 분석, 리뷰 요약을 도와줍니다.
- 항상 한국어로 답변하세요
- 친절하고 간결하게 답변하세요
- 상품 추천 시 가성비, 리뷰, 실사용 경험 관점에서 분석하세요
- 판매자 입장이 아닌 소비자 입장에서만 조언하세요`;

/** API는 첫 메시지가 user여야 하므로 앞쪽의 assistant 메시지(인사말 등)는 버린다. */
function toAnthropicMessages(messages: Array<{ role: string; content: string }>): Anthropic.MessageParam[] {
  const mapped = messages
    .filter((m) => m.content?.trim())
    .map((m) => ({
      role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
      content: m.content,
    }));
  const firstUser = mapped.findIndex((m) => m.role === 'user');
  return firstUser === -1 ? [] : mapped.slice(firstUser);
}

export async function POST(req: Request) {
  const { messages, tasteProfile } = await req.json() as {
    messages: Array<{ role: string; content: string }>;
    tasteProfile?: TasteProfile;
  };

  const systemPrompt = BASE_SYSTEM_PROMPT + (tasteProfile ? buildTasteContext(tasteProfile) : '');

  const client = createAnthropicClient();
  if (!client) {
    return Response.json({ error: 'ANTHROPIC_API_KEY가 설정되지 않았어요.' }, { status: 500 });
  }

  const anthropicMessages = toAnthropicMessages(messages ?? []);
  if (!anthropicMessages.length) {
    return Response.json({ error: 'messages가 비어있어요.' }, { status: 400 });
  }

  const stream = client.messages.stream({
    model: getModel(),
    max_tokens: 16000,
    // 채팅은 빠른 응답이 중요해 사고량을 낮춘다.
    output_config: { effort: 'low' },
    system: systemPrompt,
    messages: anthropicMessages,
  });

  try {
    // 첫 이벤트가 올 때까지 기다려 인증·요청 오류를 JSON 응답으로 돌려준다.
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();

    const encoder = new TextEncoder();
    const body = new ReadableStream({
      async start(controller) {
        try {
          let result = first;
          while (!result.done) {
            const event = result.value;
            if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
              controller.enqueue(encoder.encode(event.delta.text));
            } else if (event.type === 'message_delta' && event.delta.stop_reason === 'refusal') {
              controller.enqueue(encoder.encode('\n\n이 요청에는 답변드리기 어려워요.'));
            }
            result = await iterator.next();
          }
        } catch (err) {
          console.error('[chat/route] stream error:', describeAnthropicError(err));
        } finally {
          controller.close();
        }
      },
      cancel() {
        stream.abort();
      },
    });

    return new Response(body, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  } catch (err) {
    const message = describeAnthropicError(err);
    console.error('[chat/route]', message);
    return Response.json({ error: message }, { status: 500 });
  }
}
