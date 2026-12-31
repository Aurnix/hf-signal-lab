import type { WinlinkCatalogItem, WinlinkProductPayload } from "./types";

export function filterBulletins(items: WinlinkCatalogItem[], category: string, search: string) {
  const words = search.toLowerCase().trim().split(/\s+/);
  return items.filter(item => {
    if (category !== "ALL" && item.category.toUpperCase() !== category) return false;
    const text = [item.id, item.title, item.category, item.region, item.summary].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
}

export function bulletinBody(id: string | null, product: WinlinkProductPayload | null) {
  if (!id || !product?.ok || product.id !== id || !product.body?.trim()) return "";
  return product.body;
}

// Fetching text can succeed even if the backend fails to save a disk copy.
export function updateBulletinCache(
  items: WinlinkCatalogItem[],
  result: WinlinkProductPayload & { cached?: boolean },
) {
  return items.map(item => {
    if (item.id !== result.id) return item;
    const cached = Boolean(result.cached ?? result.from_cache);
    return { ...item, cached, cached_at: cached ? result.fetched_at ?? item.cached_at : null };
  });
}
