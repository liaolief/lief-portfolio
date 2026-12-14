const SEARCH_ENDPOINT = "https://api.firecrawl.dev/v2/search";
const SITE_URL = "https://www.amazon.com";
const SEARCH_LIMIT = 15;
const SALES_PATTERNS = String.raw`(?<![\w.,+\-−])(?<quantity>(?:[0-9]{1,3}(?:,[0-9]{3}){1,3}|[0-9]{1,12})(?:\.[0-9]{1,3})?)\s*(?<scale>[KM]?)\s*\+?\s+bought\s+in\s+(?:the\s+)?past\s+month\b`;
const QUANTITY_SCALE = { "": 1, K: 1000, M: 1000000 };
const DETAIL_PATH = /^\/(?:(?:[A-Z0-9._%'-]+\/)?dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:\/ref=[A-Z0-9._%=-]+)?\/?$/i;
const AMAZON_HOSTNAMES = new Set(["amazon.com", "www.amazon.com"]);
const RATING_CONTEXT = /^[\s.…·|:–—-]*(?:[0-5](?:\.[0-9]+)?\s+out of 5 stars(?:\s*\(?[0-9,]+\)?(?:\s+(?:ratings?|reviews?))?)?[\s.…·|:–—-]*)?$/i;
const LISTING_CONTEXT = /^(?:(?:amazon s choice|visit the(?: [\p{L}\p{N}]+){1,6} store|\d{1,4} best seller in(?: [\p{L}\p{N}]+){1,8})(?: |$))*$/u;
const CLIPPED_TITLE = /\s*(?:\.{3}|…)(?:\s*[-–|]\s*Amazon(?:\.com)?)?\s*$/i;
const OTHER_PRODUCT_CONTEXT = /\b(?:similar (?:items?|products?)|related (?:items?|products?)|see also|compared with|customers also|frequently bought together|recommended|sponsored)\b/i;

class DemoError extends Error {
  constructor(message, retryAfter = 0) {
    super(message);
    this.retryAfter = retryAfter;
  }
}

export function normalizeKeyword(value) {
  const keyword = value.normalize("NFKC").trim().replace(/\s+/g, " ");
  const allowed = /^[\p{L}\p{M}\p{N} .,'’+&/_()-]+$/u;
  return keyword.length <= 80 && allowed.test(keyword) && /[\p{L}\p{N}]/u.test(keyword) ? keyword : "";
}

export function amazonSearchUrl(keyword) {
  const url = new URL("/s", SITE_URL);
  if (keyword) url.searchParams.set("k", keyword);
  return url.href;
}

function comparableWords(text) {
  return text.normalize("NFKC").toLowerCase().replace(/^[\s#]*(?:amazon\.com\s*:\s*)?/, "")
    .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

function hasProductContext(prefix, title) {
  if (RATING_CONTEXT.test(prefix)) return true;
  if (prefix.length > 400 || OTHER_PRODUCT_CONTEXT.test(prefix)) return false;
  const descriptionWords = comparableWords(prefix);
  const clipped = CLIPPED_TITLE.test(title);
  const titleWords = comparableWords(title.replace(CLIPPED_TITLE, ""));
  let matched = 0;
  while (matched < titleWords.length && titleWords[matched] === descriptionWords[matched]) matched += 1;
  if (clipped && matched >= 5 && matched === titleWords.length) {
    return !/[.!?;]\s+\p{L}/u.test(prefix);
  }
  return matched >= 3 && matched >= Math.min(titleWords.length, 6)
    && LISTING_CONTEXT.test(descriptionWords.slice(matched).join(" "));
}

export function readMonthlySignal(text, title = "") {
  if (typeof text !== "string") return { signal: null, ambiguous: false };
  const amounts = new Set();
  let signal = null;
  for (const match of text.matchAll(new RegExp(SALES_PATTERNS, "gi"))) {
    const quantity = Number(match.groups.quantity.replaceAll(",", ""));
    const scale = match.groups.scale.toUpperCase();
    const amount = Math.round(quantity * QUANTITY_SCALE[scale]);
    if ((scale || Number.isInteger(quantity)) && Number.isSafeInteger(amount) && amount > 0) {
      amounts.add(amount);
      if (hasProductContext(text.slice(0, match.index), title)) {
        signal = { monthly_sales: amount, monthly_sales_text: match[0].replace(/\s+/g, " ") };
      }
    }
  }
  const ambiguous = amounts.size > 1;
  return { signal: ambiguous ? null : signal, ambiguous };
}

function amazonProduct(row) {
  if (typeof row?.url !== "string" || typeof row.title !== "string" || !row.title.trim()) return null;
  let url;
  try {
    url = new URL(row.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !AMAZON_HOSTNAMES.has(url.hostname) || url.port || url.username || url.password) {
    return null;
  }
  const asin = url.pathname.match(DETAIL_PATH)?.[1]?.toUpperCase();
  if (!asin) return null;
  const title = row.title.trim().replace(/^Amazon\.com\s*:\s*/i, "").slice(0, 250);
  if (!title) return null;
  return {
    asin,
    title,
    url: `${SITE_URL}/dp/${asin}`,
    ...readMonthlySignal(typeof row.description === "string" ? row.description.slice(0, 1600) : null, title),
  };
}

export function normalizeSearchResults(rows) {
  const items = new Map();
  const conflictingAsins = new Set();
  for (const row of rows.slice(0, SEARCH_LIMIT)) {
    const product = amazonProduct(row);
    if (!product) continue;
    if (product.ambiguous) conflictingAsins.add(product.asin);
    const known = items.get(product.asin);
    if (!known) {
      items.set(product.asin, product);
    } else if (known.signal && product.signal && known.signal.monthly_sales !== product.signal.monthly_sales) {
      conflictingAsins.add(product.asin);
    } else if (!known.signal && product.signal) {
      known.signal = product.signal;
    }
  }
  return [...items.values()].map(({ asin, title, url, signal }) => {
    const confirmed = conflictingAsins.has(asin) ? null : signal;
    return {
      asin, title, url,
      monthly_sales: confirmed?.monthly_sales ?? null,
      monthly_sales_text: confirmed?.monthly_sales_text ?? null,
    };
  });
}

export function rankProducts(items, limit) {
  return [...items].sort((left, right) => (right.monthly_sales ?? 0) - (left.monthly_sales ?? 0)).slice(0, limit);
}

export async function searchAmazon(keyword, { signal, fetchPage = fetch } = {}) {
  const normalized = normalizeKeyword(keyword);
  if (!normalized) throw new DemoError("请输入 1–80 个字符的商品关键词。");
  const response = await fetchPage(SEARCH_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "omit",
    redirect: "error",
    signal,
    body: JSON.stringify({
      query: `site:amazon.com inurl:dp ${normalized} "bought in past month"`,
      limit: SEARCH_LIMIT,
      sources: [{ type: "web" }],
    }),
  });
  if (response.status === 429) {
    const retryHeader = response.headers.get("retry-after") ?? "";
    const seconds = /^\d+$/.test(retryHeader) ? Number(retryHeader) : (Date.parse(retryHeader) - Date.now()) / 1000;
    const wait = Math.max(5, Math.min(86400, Math.ceil(seconds || 30)));
    throw new DemoError("免费联网查询暂时达到使用上限。可到 Amazon 继续搜索，或查看演示样本。", wait);
  }
  if (response.status === 402) throw new DemoError("搜索服务的免费额度暂不可用。仍可到 Amazon 搜索。", 30);
  if (!response.ok) throw new DemoError("联网搜索暂时不可用。可到 Amazon 继续搜索。");
  const payload = await response.json();
  const webRows = payload?.data?.web;
  if (payload?.success !== true || !Array.isArray(webRows)) {
    throw new DemoError("搜索服务返回格式异常。可到 Amazon 继续搜索。");
  }
  return normalizeSearchResults(webRows);
}

function mountDemo() {
  const form = document.querySelector("#competitor-form");
  const keyword = document.querySelector("#competitor-keyword");
  const limit = document.querySelector("#competitor-limit");
  const searchButton = document.querySelector("#competitor-search");
  const sampleButton = document.querySelector("#competitor-sample");
  const amazonLink = document.querySelector("#competitor-amazon");
  const source = document.querySelector("#competitor-result-source");
  const status = document.querySelector("#competitor-status");
  const table = document.querySelector("#competitor-table");
  const rows = document.querySelector("#competitor-rows");
  const priceHeader = document.querySelector("#competitor-price-header");
  const counts = new Intl.NumberFormat("zh-CN");
  const prices = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  const times = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short", timeZone: "Asia/Shanghai" });
  let request;
  let sampleItems;
  let result;
  let loadingMode;
  let retryAt = 0;

  function showStatus(text, error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
  }

  function updateButtons() {
    searchButton.disabled = loadingMode === "live" || Date.now() < retryAt;
    sampleButton.disabled = loadingMode === "sample";
  }

  function rowFor(item, position, mode) {
    const row = document.createElement("tr");
    row.insertCell().textContent = String(position + 1);
    const productCell = row.insertCell();
    if (item.url) {
      const link = document.createElement("a");
      link.href = item.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = item.title;
      productCell.append(link);
    } else {
      productCell.textContent = item.title;
    }
    const details = document.createElement("span");
    details.className = "competitor-secondary";
    details.textContent = [
      item.asin, item.rating == null ? null : `${item.rating} 星`,
      item.review_count == null ? null : `${counts.format(item.review_count)} 条评论`,
      item.bsr_rank == null ? null : `BSR #${item.bsr_rank}`,
    ].filter(Boolean).join(" · ");
    productCell.append(details);

    const signalCell = row.insertCell();
    if (item.monthly_sales_text) {
      const amount = document.createElement("strong");
      amount.className = "competitor-sales-count";
      amount.textContent = `≥ ${counts.format(item.monthly_sales)}`;
      const label = document.createElement("span");
      label.className = "competitor-secondary";
      label.textContent = item.monthly_sales_text;
      signalCell.append(amount, label);
    } else {
      signalCell.textContent = "暂无线索";
    }
    if (mode === "sample") row.insertCell().textContent = item.price == null ? "—" : prices.format(item.price);
    return row;
  }

  function renderResult() {
    const { items, mode, label } = result;
    const matched = rankProducts(items, Number(limit.value));
    const withSignal = matched.filter(item => item.monthly_sales_text).length;
    priceHeader.hidden = mode === "live";
    rows.replaceChildren(...matched.map((item, index) => rowFor(item, index, mode)));
    table.hidden = matched.length === 0;
    source.textContent = label;
    showStatus(items.length
      ? `展示 ${matched.length} / ${items.length} 件商品，其中 ${withSignal} 件有近月购买量线索。`
      : "搜索摘要中未找到可核对的 Amazon 美国站商品。可更换关键词或到 Amazon 搜索。");
  }

  async function load(mode, value = "") {
    if (mode === "live" && Date.now() < retryAt) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const timer = setTimeout(() => controller.abort(), 16000);
    form.setAttribute("aria-busy", "true");
    loadingMode = mode;
    updateButtons();
    table.hidden = true;
    rows.replaceChildren();
    result = null;
    source.textContent = "";
    showStatus(mode === "live" ? `正在搜索「${value}」…` : "正在加载演示样本…");
    try {
      if (mode === "live") {
        const items = await searchAmazon(value, { signal: controller.signal });
        if (request !== controller) return;
        result = { items, mode, label: `「${value}」 · 联网搜索 · ${times.format(new Date())} 北京时间` };
      } else {
        if (!sampleItems) {
          const response = await fetch(new URL("./competitor-analysis-sample.json", import.meta.url), {
            signal: controller.signal,
          });
          if (!response.ok) throw new DemoError("演示样本暂时不可用，请刷新页面后再试。");
          sampleItems = await response.json();
        }
        if (request !== controller) return;
        result = { items: sampleItems, mode, label: "合成演示样本 · Wireless earbuds" };
      }
      renderResult();
    } catch (error) {
      if (request !== controller) return;
      const generic = mode === "live"
        ? "暂时无法完成联网搜索。可到 Amazon 继续搜索，或查看演示样本。"
        : "演示样本加载失败，请刷新页面后再试。";
      const message = controller.signal.aborted ? "查询超时，请稍后重试。" :
        error instanceof DemoError ? error.message : generic;
      if (mode === "live" && error instanceof DemoError && error.retryAfter > 0) {
        retryAt = Date.now() + error.retryAfter * 1000;
        setTimeout(updateButtons, error.retryAfter * 1000);
      }
      showStatus(message, true);
    } finally {
      clearTimeout(timer);
      if (request === controller) {
        form.removeAttribute("aria-busy");
        loadingMode = null;
        updateButtons();
        request = null;
      }
    }
  }

  keyword.addEventListener("input", () => {
    keyword.setCustomValidity("");
    amazonLink.href = amazonSearchUrl(normalizeKeyword(keyword.value));
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    const value = normalizeKeyword(keyword.value);
    if (!value) {
      keyword.setCustomValidity("请输入有效的商品关键词。");
      keyword.reportValidity();
      return;
    }
    amazonLink.href = amazonSearchUrl(value);
    load("live", value);
  });
  sampleButton.addEventListener("click", () => load("sample"));
  limit.addEventListener("change", () => {
    if (result) renderResult();
  });
  load("sample");
}

if (typeof document !== "undefined") mountDemo();
