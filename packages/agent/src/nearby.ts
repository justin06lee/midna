/**
 * Looking up what's around a point: shops, PC bangs, masjids, cafés. In
 * Korea through Kakao's Local API (keyword and category search, 100,000
 * free calls a day each, a REST API key from developers.kakao.com with the
 * Kakao Map API switched on). Only the search words and the point go to
 * Kakao, for that one call; nothing else about the user does.
 */

export interface NearbyHit {
  name: string;
  /** Metres from the point searched around. */
  distance_m: number | null;
  lat: number;
  lon: number;
  category: string | null;
  address: string | null;
  phone: string | null;
  url: string | null;
  /** "kakao:<id>": saved on a bookmark made from it. */
  ref: string;
}

export interface NearbyQuery {
  /** Words to search for ("PC방", "모스크", "다이소"). */
  query?: string;
  /** A Kakao category group code instead of (or with) words. */
  category?: KakaoCategory;
  lat: number;
  lon: number;
  /** Metres, at most 20,000. */
  radius: number;
  /** At most 15. */
  limit: number;
  sort: "distance" | "accuracy";
}

export type NearbySearch = (q: NearbyQuery, signal?: AbortSignal) => Promise<NearbyHit[]>;

/** Kakao's category groups, and what each is. */
export const KAKAO_CATEGORIES = {
  MT1: "대형마트 (supermarket)", CS2: "편의점 (convenience store)", PS3: "어린이집·유치원", SC4: "학교 (school)", AC5: "학원 (academy)", PK6: "주차장 (parking)",
  OL7: "주유소·충전소 (fuel, charging)", SW8: "지하철역 (subway station)", BK9: "은행 (bank)", CT1: "문화시설 (culture)", AG2: "중개업소 (estate agent)", PO3: "공공기관 (public office)",
  AT4: "관광명소 (sights)", AD5: "숙박 (lodging)", FD6: "음식점 (restaurant)", CE7: "카페 (café)", HP8: "병원 (hospital, clinic)", PM9: "약국 (pharmacy)",
} as const;
export type KakaoCategory = keyof typeof KAKAO_CATEGORIES;

/** Roughly South Korea: where Kakao's places are worth asking for. */
export const inKorea = (p: { lat: number; lon: number }) => p.lat >= 33 && p.lat <= 38.7 && p.lon >= 124.5 && p.lon <= 131.9;

type KakaoDoc = {
  id: string; place_name: string; category_name: string; phone: string; address_name: string; road_address_name: string; x: string; y: string; place_url: string; distance: string;
};

export function kakaoSearch(key: string, fetcher: typeof fetch = fetch): NearbySearch {
  return async (q, signal) => {
    if (!q.query && !q.category) throw new Error("give words to search for, a category, or both");
    const url = new URL(`https://dapi.kakao.com/v2/local/search/${q.query ? "keyword" : "category"}.json`);
    if (q.query) url.searchParams.set("query", q.query);
    if (q.category) url.searchParams.set("category_group_code", q.category);
    url.searchParams.set("x", String(q.lon));
    url.searchParams.set("y", String(q.lat));
    url.searchParams.set("radius", String(Math.round(Math.min(20_000, Math.max(0, q.radius)))));
    url.searchParams.set("size", String(Math.min(15, Math.max(1, q.limit))));
    url.searchParams.set("sort", q.sort);
    const res = await fetcher(url, { headers: { Authorization: `KakaoAK ${key}` }, signal: signal ?? AbortSignal.timeout(10_000) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 401) throw new Error(`Kakao refused the key (401): check places.kakaoKey in config.json${body ? ` — ${body.slice(0, 200)}` : ""}`);
      if (res.status === 403) throw new Error(`Kakao refused the call (403): the app needs the Kakao Map API switched on (앱 관리 → 카카오맵 → 사용 설정 ON)${body ? ` — ${body.slice(0, 200)}` : ""}`);
      throw new Error(`Kakao answered ${res.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
    }
    const data = (await res.json()) as { documents?: KakaoDoc[] };
    return (data.documents ?? []).map((d) => ({
      name: d.place_name,
      distance_m: d.distance ? Number(d.distance) : null,
      lat: Number(d.y),
      lon: Number(d.x),
      category: d.category_name || null,
      address: d.road_address_name || d.address_name || null,
      phone: d.phone || null,
      url: d.place_url || null,
      ref: `kakao:${d.id}`,
    }));
  };
}
