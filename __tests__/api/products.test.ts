/** @jest-environment node */
// Mock the Anthropic client before importing the route
const mockParse = jest.fn();
jest.mock('@/lib/anthropic', () => ({
  ...jest.requireActual('@/lib/anthropic'),
  createAnthropicClient: jest.fn(() =>
    process.env.ANTHROPIC_API_KEY ? { messages: { parse: mockParse } } : null,
  ),
}));

// Mock taste-context
jest.mock('@/lib/taste-context', () => ({
  buildTasteContext: jest.fn(() => ''),
}));

import { POST } from '@/app/api/products/route';

const NAVER_ITEM = {
  title: '<b>노트북</b> 추천',
  link: 'https://example.com/product/1',
  image: 'https://example.com/img.jpg',
  lprice: '1000000',
  hprice: '1200000',
  mallName: '쿠팡',
  productId: 'prod-001',
  brand: 'Samsung',
  maker: 'Samsung Electronics',
};

function makePostRequest(body: object) {
  return new Request('http://localhost/api/products', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function makeNaverResponse(items: object[]) {
  return new Response(JSON.stringify({ items }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('POST /api/products', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.NAVER_CLIENT_ID = 'test-naver-id';
    process.env.NAVER_CLIENT_SECRET = 'test-naver-secret';
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
    mockParse.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it('returns 500 when no API key and no naverItems', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.NAVER_CLIENT_ID;
    delete process.env.NAVER_CLIENT_SECRET;
    jest.spyOn(global, 'fetch').mockResolvedValue(makeNaverResponse([]));
    const res = await POST(makePostRequest({ query: '노트북' }));
    expect(res.status).toBe(500);
  });

  it('returns Naver fallback when no API key but naverItems exist', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    jest.spyOn(global, 'fetch').mockResolvedValue(makeNaverResponse([NAVER_ITEM]));
    const res = await POST(makePostRequest({ query: '노트북' }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.products).toHaveLength(1);
    expect(data.products[0].name).toBe('노트북 추천');
  });

  it('returns Naver fallback when Claude throws and naverItems available', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(makeNaverResponse([NAVER_ITEM]));
    mockParse.mockRejectedValue(new Error('Claude API error'));
    const res = await POST(makePostRequest({ query: '노트북' }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.products).toHaveLength(1);
    expect(data.reviewSummary.oneLineSummary).toContain('네이버');
  });

  it('returns 500 when Claude throws and no naverItems', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(makeNaverResponse([]));
    mockParse.mockRejectedValue(new Error('Claude API error'));
    const res = await POST(makePostRequest({ query: '노트북' }));
    expect(res.status).toBe(500);
  });

  it('merges Claude analysis with Naver products on success', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(makeNaverResponse([NAVER_ITEM]));

    const analysis = {
      title: 'Samsung 노트북 비교',
      productAnalyses: [
        {
          index: 0,
          rating: 4.5,
          reviewCount: 1234,
          shipping: '무료배송',
          tags: ['가성비', '경량'],
          pros: ['가벼움'],
          cons: ['배터리'],
          aiScore: 88,
          recommended: true,
        },
      ],
      comparisonSpecs: [],
      reviewSummary: {
        totalReviews: 100,
        positiveRatio: 80,
        positiveTags: [],
        negativeTags: [],
        oneLineSummary: '전반적으로 만족도가 높습니다.',
      },
    };

    mockParse.mockResolvedValue({ stop_reason: 'end_turn', parsed_output: analysis });

    const res = await POST(makePostRequest({ query: '노트북' }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.title).toBe('Samsung 노트북 비교');
    expect(data.products[0].rating).toBe(4.5);
    expect(data.products[0].aiScore).toBe(88);
    expect(data.products[0].recommended).toBe(true);
  });
});

describe('POST /api/products – Claude edge cases', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv, ANTHROPIC_API_KEY: 'test-anthropic-key', NAVER_CLIENT_ID: 'id', NAVER_CLIENT_SECRET: 'secret' };
    mockParse.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it('falls back to Naver results when Claude refuses', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(makeNaverResponse([NAVER_ITEM]));
    mockParse.mockResolvedValue({ stop_reason: 'refusal', parsed_output: null });
    const res = await POST(makePostRequest({ query: '노트북' }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.reviewSummary.oneLineSummary).toContain('네이버');
  });

  it('marks AI-only products as estimated when Naver has no results', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(makeNaverResponse([]));
    mockParse.mockResolvedValue({
      stop_reason: 'end_turn',
      parsed_output: {
        title: '추천',
        products: [{
          id: 'a', name: '노트북 A', brand: 'B', price: 100, rating: 4.2, reviewCount: 10,
          shipping: '무료배송', tags: [], pros: [], cons: [], aiScore: 70, recommended: true,
        }],
        comparisonSpecs: [],
        reviewSummary: { totalReviews: 0, positiveRatio: 0, positiveTags: [], negativeTags: [], oneLineSummary: '' },
      },
    });
    const res = await POST(makePostRequest({ query: '노트북' }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.products[0].estimated).toBe(true);
  });
});
