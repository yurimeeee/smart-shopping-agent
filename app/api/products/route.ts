import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { createAnthropicClient, getModel } from '@/lib/anthropic';
import { buildTasteContext } from '@/lib/taste-context';
import type { TasteProfile } from '@/lib/types';
import { toSearchKeyword } from '@/lib/search-keyword';

interface NaverItem {
  title: string;
  link: string;
  image: string;
  lprice: string;
  hprice: string;
  mallName: string;
  productId: string;
  brand: string;
  maker: string;
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]*>/g, '');
}

function proxyImage(url: string): string {
  if (!url) return '';
  return `/api/image-proxy?url=${encodeURIComponent(url)}`;
}

async function searchNaverShopping(query: string, clientId: string, clientSecret: string): Promise<NaverItem[]> {
  const q = encodeURIComponent(query);
  const res = await fetch(`https://openapi.naver.com/v1/search/shop.json?query=${q}&display=12&sort=sim`, {
    headers: {
      'X-Naver-Client-Id': clientId,
      'X-Naver-Client-Secret': clientSecret,
    },
  });
  if (!res.ok) return [];
  const data = await res.json() as { items?: NaverItem[] };
  return data.items ?? [];
}

const ANALYSIS_SYSTEM_PROMPT = `당신은 한국 온라인 쇼핑 전문 AI입니다. 제공된 실제 상품 목록 중 사용자 요청과 취향에 가장 부합하는 3~5개만 선별하여 분석하세요.
- 제공된 목록을 전부 분석할 필요는 없습니다. 사용자 취향 프로필(가격 우선순위, 태그 등)이 주어졌다면 이를 최우선 기준으로 상품을 골라내세요
- 예: 가성비 우선 취향이면 목록 중 가격이 낮은 상품 위주로, 프리미엄 우선 취향이면 가격이 높거나 브랜드 가치가 높은 상품 위주로 선별하세요
- 제공된 실제 상품 데이터를 기반으로 현실적인 분석을 하세요
- aiScore는 0-100 사이 정수로, 가장 추천되는 상품 1개만 recommended: true로 설정하세요
- rating은 해당 카테고리 시장 평균을 참고하여 3.5~5.0 사이로 추정하세요
- reviewCount는 상품 카테고리와 브랜드를 고려해 현실적으로 추정하세요`;

const AI_ONLY_SYSTEM_PROMPT = `당신은 한국 온라인 쇼핑 전문 AI입니다. 사용자 요청에 맞는 실제 한국 시장 상품 3개를 추천하고 분석하세요.
- 실제 존재할 법한 구체적인 브랜드와 제품명을 사용하세요
- 가격은 한국 원화 기준 실제 시세에 맞게 설정하세요 (숫자만, 단위 없이)
- 장단점은 실제 소비자 관점으로 현실적으로 작성하세요
- aiScore는 0-100 사이 정수로, 가장 추천되는 상품 1개만 recommended: true로 설정하세요`;

const ComparisonSpecSchema = z.object({
  key: z.string(),
  label: z.string(),
  values: z.array(z.string()).describe('상품 순서대로 각 항목 값'),
  bestIndex: z.number().int().describe('가장 우수한 제품의 인덱스 (0-based), 없으면 -1'),
});

const ReviewTagSchema = z.object({ label: z.string(), count: z.number().int() });

const ReviewSummarySchema = z.object({
  totalReviews: z.number().int(),
  positiveRatio: z.number().int(),
  positiveTags: z.array(ReviewTagSchema),
  negativeTags: z.array(ReviewTagSchema),
  oneLineSummary: z.string(),
});

const AnalysisSchema = z.object({
  title: z.string(),
  productAnalyses: z.array(
    z.object({
      index: z.number().int(),
      rating: z.number(),
      reviewCount: z.number().int(),
      shipping: z.string(),
      tags: z.array(z.string()),
      pros: z.array(z.string()),
      cons: z.array(z.string()),
      aiScore: z.number().int(),
      recommended: z.boolean(),
    }),
  ),
  comparisonSpecs: z.array(ComparisonSpecSchema),
  reviewSummary: ReviewSummarySchema,
});

const GeneratedSchema = z.object({
  title: z.string(),
  products: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      brand: z.string(),
      price: z.number().int(),
      originalPrice: z.number().int().optional(),
      rating: z.number(),
      reviewCount: z.number().int(),
      shipping: z.string(),
      tags: z.array(z.string()),
      pros: z.array(z.string()),
      cons: z.array(z.string()),
      aiScore: z.number().int(),
      recommended: z.boolean(),
    }),
  ),
  comparisonSpecs: z.array(ComparisonSpecSchema),
  reviewSummary: ReviewSummarySchema,
});

class AiOutputError extends Error {}

/** 구조화 출력 한 번 호출. 거절·파싱 실패는 AiOutputError로 던진다. */
async function parseStructured<T extends z.ZodType>(
  client: Anthropic,
  schema: T,
  system: string,
  userMessage: string,
): Promise<z.infer<T>> {
  const response = await client.messages.parse({
    model: getModel(),
    max_tokens: 16000,
    output_config: { effort: 'medium', format: zodOutputFormat(schema) },
    system,
    messages: [{ role: 'user', content: userMessage }],
  });
  if (response.stop_reason === 'refusal') throw new AiOutputError('refused');
  const parsed = schema.safeParse(response.parsed_output);
  if (!parsed.success) throw new AiOutputError('invalid-output');
  return parsed.data;
}

interface ComparisonSpecInput {
  key: string;
  label: string;
  values: string[];
  bestIndex: number;
}

function buildComparisonMatrix(productIds: string[], specs: ComparisonSpecInput[] | undefined) {
  return {
    productIds,
    specs: (specs ?? []).map((s) => ({
      key: s.key,
      label: s.label,
      values: Object.fromEntries(productIds.map((id, i) => [id, s.values[i] ?? ''])),
      best: s.bestIndex >= 0 ? productIds[s.bestIndex] : undefined,
    })),
  };
}

function buildNaverFallback(query: string, naverItems: NaverItem[]) {
  const products = naverItems.map((item, i) => {
    const lprice = parseInt(item.lprice) || 0;
    const hprice = parseInt(item.hprice) || 0;
    return {
      id: item.productId || String(i),
      name: stripHtml(item.title),
      brand: item.brand || item.maker || item.mallName,
      price: lprice,
      originalPrice: hprice > lprice ? hprice : undefined,
      image: proxyImage(item.image),
      link: item.link,
      mallName: item.mallName,
      rating: 4.0,
      reviewCount: 0,
      shipping: '판매처 확인 필요',
      tags: [] as string[],
      pros: [] as string[],
      cons: [] as string[],
      aiScore: 0,
      recommended: i === 0,
    };
  });
  const productIds = products.map((p) => p.id);
  return {
    title: `"${query}" 검색 결과`,
    products,
    comparisonMatrix: { productIds, specs: [] },
    reviewSummary: {
      totalReviews: 0,
      positiveRatio: 0,
      positiveTags: [],
      negativeTags: [],
      oneLineSummary: 'AI 분석을 불러오지 못해 네이버 쇼핑 검색 결과를 표시합니다.',
    },
  };
}

export async function POST(req: Request) {
  const { query, tasteProfile } = await req.json() as { query: string; tasteProfile?: TasteProfile };

  if (!query?.trim()) {
    return Response.json({ error: 'query가 비어있어요.' }, { status: 400 });
  }

  const naverId = process.env.NAVER_CLIENT_ID;
  const naverSecret = process.env.NAVER_CLIENT_SECRET;
  // Step 1: Naver Shopping 검색 (AI 실패 시 폴백용으로 먼저 실행)
  const searchKeyword = toSearchKeyword(query);
  const naverItems = naverId && naverSecret
    ? await searchNaverShopping(searchKeyword, naverId, naverSecret).catch(() => [] as NaverItem[])
    : [] as NaverItem[];

  const client = createAnthropicClient();
  if (!client) {
    if (naverItems.length > 0) return Response.json(buildNaverFallback(query, naverItems));
    return Response.json({ error: 'No API key' }, { status: 500 });
  }

  const tasteCtx = tasteProfile ? buildTasteContext(tasteProfile) : '';

  try {
    if (naverItems.length > 0) {
      const productSummaries = naverItems.map((item, i) => ({
        index: i,
        name: stripHtml(item.title),
        brand: item.brand || item.maker || item.mallName,
        price: parseInt(item.lprice) || 0,
        mallName: item.mallName,
      }));

      const prompt = `사용자 요청: "${query}"\n\n실제 검색된 상품 목록:\n${JSON.stringify(productSummaries, null, 2)}\n\n위 상품들을 분석해주세요.`;
      const analysis = await parseStructured(client, AnalysisSchema, ANALYSIS_SYSTEM_PROMPT + tasteCtx, prompt);

      // Step 2: Naver 상품 데이터 + AI 분석 병합 (목록에 없는 index는 버린다)
      const products = analysis.productAnalyses
        .filter((a) => naverItems[a.index])
        .map((a) => {
          const naver = naverItems[a.index];
          const lprice = parseInt(naver.lprice) || 0;
          const hprice = parseInt(naver.hprice) || 0;
          return {
            id: naver.productId || String(a.index),
            name: stripHtml(naver.title),
            brand: naver.brand || naver.maker || naver.mallName,
            price: lprice,
            originalPrice: hprice > lprice ? hprice : undefined,
            image: proxyImage(naver.image),
            link: naver.link,
            mallName: naver.mallName,
            rating: a.rating,
            reviewCount: a.reviewCount,
            shipping: a.shipping,
            tags: a.tags,
            pros: a.pros,
            cons: a.cons,
            aiScore: a.aiScore,
            recommended: a.recommended,
          };
        });

      if (products.length === 0) throw new AiOutputError('no-products');

      const productIds = products.map((p) => p.id);
      const comparisonMatrix = buildComparisonMatrix(productIds, analysis.comparisonSpecs);

      return Response.json({ title: analysis.title, products, comparisonMatrix, reviewSummary: analysis.reviewSummary });
    }

    // Fallback: Naver 결과 없을 때 AI 단독 생성
    const data = await parseStructured(client, GeneratedSchema, AI_ONLY_SYSTEM_PROMPT + tasteCtx, query);
    const products = data.products.map((p) => ({ ...p, estimated: true }));
    const productIds = products.map((p) => p.id);
    const comparisonMatrix = buildComparisonMatrix(productIds, data.comparisonSpecs);

    return Response.json({ title: data.title, products, comparisonMatrix, reviewSummary: data.reviewSummary });

  } catch (err) {
    console.error('[products/route] Claude error, trying Naver fallback:', err);
    if (naverItems.length > 0) return Response.json(buildNaverFallback(query, naverItems));
    return Response.json({ error: String(err) }, { status: 500 });
  }
}
