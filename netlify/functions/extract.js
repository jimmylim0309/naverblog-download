const https = require('https');
const cheerio = require('cheerio');
const JSZip = require('jszip');

const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';

// HTTP/HTTPS 요청 함수 (리다이렉션 · 타임아웃 처리 포함)
function fetchText(url, options = {}) {
  const { timeoutMs = 8000, redirects = 3 } = options;

  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': MOBILE_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7'
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects'));

        let redirectUrl = res.headers.location;
        if (!redirectUrl.startsWith('http')) {
          try {
            redirectUrl = new URL(redirectUrl, url).toString();
          } catch (e) {
            redirectUrl = 'https://m.blog.naver.com' + redirectUrl;
          }
        }
        return fetchText(redirectUrl, { timeoutMs, redirects: redirects - 1 })
          .then(resolve)
          .catch(reject);
      }

      // Collect raw buffers so multi-byte UTF-8 characters split across chunks are not broken
      const chunks = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });

    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Request timeout')));
  });
}

// ---------------------------------------------------------------------------
// 날짜/숫자 포맷 (KST 고정: 서버리스 리전과 무관하게 한국 시간으로 기록)
// ---------------------------------------------------------------------------
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

function kstParts(date = new Date()) {
  const d = new Date(date.getTime() + KST_OFFSET_MS);
  const pad = n => String(n).padStart(2, '0');
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    compactDate: `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  };
}

function formatKstTimestamp(date = new Date()) {
  const { date: ymd, time } = kstParts(date);
  return `${ymd} ${time} (KST)`;
}

function formatNumber(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// ---------------------------------------------------------------------------
// 블로그 ID 추출 및 방문자 수 조회
// ---------------------------------------------------------------------------
const RESERVED_SEGMENTS = new Set([
  'postview.naver',
  'postview.nhn',
  'nblogmain.naver',
  'nvisitorgp4ajax.nhn',
  'bloghome.naver',
  'main'
]);

function extractBlogId(url) {
  if (!url) return null;
  const clean = String(url).trim().replace(/\/+$/, '');

  // 1) ?blogId=xxx (PostView.naver 등)
  const paramMatch = clean.match(/[?&]blogId=([A-Za-z0-9_.\-]+)/i);
  if (paramMatch) return paramMatch[1];

  // 2) blog.naver.com/xxx, m.blog.naver.com/xxx
  const urlMatch = clean.match(/(?:m\.)?blog\.naver\.com\/([A-Za-z0-9_.\-]+)/i);
  if (urlMatch) {
    const candidate = urlMatch[1];
    if (!RESERVED_SEGMENTS.has(candidate.toLowerCase())) return candidate;
  }

  return null;
}

// 블로그 방문자 수 (오늘 / 전체)
// 1순위: 모바일 블로그 홈 HTML 안의 dayVisitorCount · totalVisitorCount
// 2순위: 공식 방문자 XML(NVisitorgp4Ajax.nhn) 에서 오늘 값
async function fetchVisitorCounts(blogId) {
  const counts = { today: null, total: null };
  if (!blogId) return counts;

  try {
    const homeHtml = await fetchText(`https://m.blog.naver.com/${blogId}`);
    const totalMatch = homeHtml.match(/"totalVisitorCount"\s*:\s*(\d+)/);
    const todayMatch = homeHtml.match(/"dayVisitorCount"\s*:\s*(\d+)/);

    if (totalMatch) counts.total = parseInt(totalMatch[1], 10);
    if (todayMatch) counts.today = parseInt(todayMatch[1], 10);

    if (counts.today === null) {
      const textMatch = homeHtml.match(/오늘\s*([\d,]+)[\s\S]{0,120}?전체\s*([\d,]+)/);
      if (textMatch) {
        counts.today = parseInt(textMatch[1].replace(/,/g, ''), 10);
        if (counts.total === null) counts.total = parseInt(textMatch[2].replace(/,/g, ''), 10);
      }
    }
  } catch (error) {
    console.warn(`Visitor home fetch failed for ${blogId}:`, error.message);
  }

  if (counts.today === null) {
    try {
      const xml = await fetchText(`https://blog.naver.com/NVisitorgp4Ajax.nhn?blogId=${encodeURIComponent(blogId)}`);
      const entries = [...xml.matchAll(/<visitorcnt\s+id="(\d{8})"\s+cnt="(\d+)"/g)]
        .map(m => ({ id: m[1], cnt: parseInt(m[2], 10) }));

      if (entries.length > 0) {
        const todayKey = kstParts().compactDate;
        const todayEntry = entries.find(e => e.id === todayKey);
        counts.today = todayEntry ? todayEntry.cnt : entries[entries.length - 1].cnt;
      }
    } catch (error) {
      console.warn(`Visitor XML fetch failed for ${blogId}:`, error.message);
    }
  }

  return counts;
}

// 동시 실행 수 제한 (네이버 과도 요청 방지)
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}

// ---------------------------------------------------------------------------
// 파일 상단 헤더 생성
// ---------------------------------------------------------------------------
function buildHeader({ title, sourceUrl, extractedAt, visitor, includeVisitorStats, includeDateStamp }) {
  if (!includeVisitorStats && !includeDateStamp) return '';

  const bar = '='.repeat(49);
  const lines = [bar, '네이버 블로그 텍스트 추출 정보', bar];

  if (includeDateStamp) {
    lines.push(`• 제목      : ${title}`);
    lines.push(`• 원본 URL  : ${sourceUrl}`);
    lines.push(`• 추출 일시 : ${formatKstTimestamp(extractedAt)}`);
  }

  if (includeVisitorStats) {
    if (includeDateStamp) lines.push('-'.repeat(49));
    lines.push('[블로그 방문자 수]');
    const today = formatNumber(visitor && visitor.today);
    const total = formatNumber(visitor && visitor.total);
    lines.push(`• 오늘 방문자(Today) : ${today === null ? '조회 불가' : today + ' 명'}`);
    lines.push(`• 전체 방문자(Total) : ${total === null ? '조회 불가' : total + ' 명'}`);
  }

  lines.push(bar, '');
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 블로그 단일 개체 파싱 함수
// ---------------------------------------------------------------------------
async function parseSingleBlog(url, index) {
  try {
    const sourceUrl = url.trim();
    if (!sourceUrl) return null;

    let targetUrl = sourceUrl;
    if (targetUrl.includes('blog.naver.com') && !targetUrl.includes('m.blog.naver.com')) {
      targetUrl = targetUrl.replace('blog.naver.com', 'm.blog.naver.com');
    }

    const html = await fetchText(targetUrl);
    const $ = cheerio.load(html);

    // 제목 추출
    let title = $('meta[property="og:title"]').attr('content') || $('.se-title-text').text() || $('title').text();
    title = title.replace(/[\\/:*?"<>|]/g, '').trim();
    if (!title) title = `blog_content_${index + 1}`;

    // 본문 추출
    let textPieces = [];
    const textSelectors = [
      '.se-component-text',
      '.se-text-paragraph',
      '.se-module-text',
      '.post_area',
      '#post-view-zone'
    ];

    textSelectors.forEach(selector => {
      $(selector).each((_, el) => {
        const text = $(el).text().trim();
        if (text) textPieces.push(text);
      });
    });

    if (textPieces.length === 0) {
      $('.se-main-container p, .se-main-container span').each((_, el) => {
        const text = $(el).text().trim();
        if (text && !textPieces.includes(text)) textPieces.push(text);
      });
    }

    const content = textPieces
      .join('\n')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .join('\n');

    if (!content) return null;

    return { title, content, sourceUrl, blogId: extractBlogId(sourceUrl) };
  } catch (error) {
    console.error(`Error parsing ${url}:`, error);
    return null;
  }
}

exports.handler = async (event, context) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const { urls } = body;
    const includeVisitorStats = body.includeVisitorStats === true;
    const includeDateStamp = body.includeDateStamp === true;
    const extractedAt = new Date();

    if (!urls || !Array.isArray(urls) || urls.length === 0) {
      return {
        statusCode: 400,
        body: JSON.stringify({ message: '하나 이상의 올바른 URL을 입력해야 합니다.' })
      };
    }

    // 최대 20개 URL 제한 (서버리스 함수 타임아웃 방지)
    const targetUrls = urls.slice(0, 20);

    // 방문자 수 조회는 본문 추출과 동시에 시작하고, 늦어지면 해당 항목만 '조회 불가'로 처리
    let visitorPromise = Promise.resolve(new Map());
    if (includeVisitorStats) {
      const blogIds = [...new Set(targetUrls.map(extractBlogId).filter(Boolean))];
      visitorPromise = mapWithConcurrency(blogIds, 4, async (blogId) => {
        const counts = await fetchVisitorCounts(blogId);
        return [blogId, counts];
      })
        .then(entries => new Map(entries))
        .catch(() => new Map());
    }

    const results = await Promise.all(targetUrls.map((url, idx) => parseSingleBlog(url, idx)));
    const validResults = results.filter(item => item !== null);

    if (validResults.length === 0) {
      return {
        statusCode: 400,
        body: JSON.stringify({ message: '입력한 URL에서 본문 텍스트를 추출하지 못했습니다.' })
      };
    }

    // 방문자 조회는 전체 5초까지만 기다리고, 그 뒤에는 조회 실패로 안전하게 넘어감
    let visitorMap = new Map();
    if (includeVisitorStats) {
      visitorMap = await Promise.race([
        visitorPromise,
        new Promise(resolve => setTimeout(() => resolve(new Map()), 5000))
      ]);
    }

    // 개별 텍스트 파일 목록 생성 (파일명 중복 처리)
    const usedTitles = new Set();
    const files = validResults.map((item, idx) => {
      let fileName = item.title;
      if (usedTitles.has(fileName)) {
        fileName = `${fileName}_${idx + 1}`;
      }
      usedTitles.add(fileName);

      const header = buildHeader({
        title: item.title,
        sourceUrl: item.sourceUrl,
        extractedAt,
        visitor: item.blogId ? visitorMap.get(item.blogId) : null,
        includeVisitorStats,
        includeDateStamp
      });

      return { name: `${fileName}.txt`, content: header + item.content };
    });

    // ZIP 파일도 함께 생성 (ZIP / 개별 다운로드 중 선택 가능)
    const zip = new JSZip();
    files.forEach(file => zip.file(file.name, file.content));
    const zipBase64 = await zip.generateAsync({ type: 'base64' });

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: files,
        zipData: zipBase64,
        count: files.length,
        options: { includeVisitorStats, includeDateStamp }
      })
    };

  } catch (error) {
    return {
      statusCode: 500,
      body: JSON.stringify({ message: '서버 에러가 발생했습니다: ' + error.message })
    };
  }
};
