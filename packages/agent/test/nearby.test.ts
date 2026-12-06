import { expect, test } from "bun:test";
import { inKorea, kakaoSearch } from "../src/nearby.ts";

/** Kakao's Local API, as its docs give it: x is longitude, y latitude, distance a string of metres. */
test("a keyword search asks Kakao around the point and reads its places", async () => {
  const asked: Array<{ url: string; auth: string | null }> = [];
  const fake = (async (url: URL, init: RequestInit) => {
    asked.push({ url: String(url), auth: new Headers(init.headers).get("authorization") });
    return Response.json({
      meta: { total_count: 1, pageable_count: 1, is_end: true },
      documents: [{ id: "123", place_name: "레드PC방 관평점", category_name: "가정,생활 > PC방", category_group_code: "", category_group_name: "", phone: "042-000-0000", address_name: "대전 유성구 관평동 1", road_address_name: "대전 유성구 관평2로 1", x: "127.39255", y: "36.42615", place_url: "http://place.map.kakao.com/123", distance: "37" }],
    });
  }) as unknown as typeof fetch;
  const hits = await kakaoSearch("KEY", fake)({ query: "PC방", lat: 36.4258, lon: 127.3921, radius: 1500, limit: 8, sort: "distance" });
  const u = new URL(asked[0]!.url);
  expect(u.origin + u.pathname).toBe("https://dapi.kakao.com/v2/local/search/keyword.json");
  expect(Object.fromEntries(u.searchParams)).toEqual({ query: "PC방", x: "127.3921", y: "36.4258", radius: "1500", size: "8", sort: "distance" });
  expect(asked[0]!.auth).toBe("KakaoAK KEY");
  expect(hits).toEqual([{ name: "레드PC방 관평점", distance_m: 37, lat: 36.42615, lon: 127.39255, category: "가정,생활 > PC방", address: "대전 유성구 관평2로 1", phone: "042-000-0000", url: "http://place.map.kakao.com/123", ref: "kakao:123" }]);
});

test("a category search goes to the category endpoint; a refused key says what to fix", async () => {
  let path = "";
  const ok = (async (url: URL) => ((path = url.pathname), Response.json({ documents: [] }))) as unknown as typeof fetch;
  expect(await kakaoSearch("KEY", ok)({ category: "PM9", lat: 36.4, lon: 127.4, radius: 50_000, limit: 40, sort: "distance" })).toEqual([]);
  expect(path).toBe("/v2/local/search/category.json");
  const no = (async () => new Response('{"errorType":"AccessDeniedError"}', { status: 401 })) as unknown as typeof fetch;
  await expect(kakaoSearch("BAD", no)({ query: "x", lat: 36.4, lon: 127.4, radius: 100, limit: 1, sort: "distance" })).rejects.toThrow(/kakaoKey/);
  await expect(kakaoSearch("KEY", ok)({ lat: 36.4, lon: 127.4, radius: 100, limit: 1, sort: "distance" })).rejects.toThrow(/words to search for/);
  expect(inKorea({ lat: 36.4258, lon: 127.3921 })).toBe(true);
  expect(inKorea({ lat: 37.33, lon: -122.03 })).toBe(false);
});
