import { prisma } from "@/lib/db";
import type { MetadataRoute } from "next";
import { PUBLIC_SUPPLIER_WHERE } from "@/lib/public-product";
import { enumerateSitemapEntries, invalidateFailedProjections } from "@/lib/s1-read-tx";

export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = (process.env.NEXT_PUBLIC_SITE_URL || "https://kuangpeiyun.com").replace(/\/$/, "");

  // KPY-V2-S1-01：sitemap 只列出"已核准值投影"有效**且**满足 PUBLIC_PN_WHERE
  // 的件号 slug；未批准 slug、已下架/隐藏/驳回件号都不入索引；
  // 不使用任意 seoTitle / seoDescription。
  //
  // ROUND-10（AB-02）：全量枚举改用独立分批方案（s1-read-tx.enumerateSitemapEntries），
  // 与精确搜索的候选上限完全分离：
  //  - 按投影主键游标分批，每批独立快照复核；
  //  - 批次上限 200 × 1000 = 20 万条，达到上限即截断（只输出已核验条目）；
  //  - 不再因场景超过搜索预算而整体 503，也绝不输出未核验 slug。
  const enumeration = await enumerateSitemapEntries("sitemap");
  await invalidateFailedProjections(enumeration.failures);
  if (enumeration.truncated) {
    console.warn("[sitemap] enumeration truncated at batch budget", {
      code: "SITEMAP_ENUMERATION_TRUNCATED",
      checked: enumeration.checked,
      batches: enumeration.batches,
    });
  }

  const [brands, equipment, suppliers] = await Promise.all([
    prisma.brand.findMany({ where: { status: "ACTIVE" }, select: { slug: true, updatedAt: true } }),
    prisma.equipment.findMany({ where: { status: "ACTIVE" }, select: { slug: true, updatedAt: true } }),
    prisma.supplier.findMany({ where: PUBLIC_SUPPLIER_WHERE, select: { slug: true, updatedAt: true } }),
  ]);

  const staticPages: MetadataRoute.Sitemap = [
    { url: base, lastModified: new Date(), priority: 1 },
    { url: `${base}/equipment`, priority: 0.9 },
    { url: `${base}/part-number`, priority: 0.9 },
    { url: `${base}/suppliers`, priority: 0.8 },
    { url: `${base}/brands`, priority: 0.8 },
    { url: `${base}/rfq`, priority: 0.7 },
  ];

  const brandPages: MetadataRoute.Sitemap = brands.map((b) => ({
    url: `${base}/brands/${b.slug}`,
    lastModified: b.updatedAt,
    priority: 0.7,
  }));

  const equipmentPages: MetadataRoute.Sitemap = equipment.map((e) => ({
    url: `${base}/equipment/${e.slug}`,
    lastModified: e.updatedAt,
    priority: 0.8,
  }));

  const partPages: MetadataRoute.Sitemap = enumeration.entries.map((p) => ({
    url: `${base}/part-number/${p.slug}`,
    lastModified: p.updatedAt,
    priority: 0.9,
  }));

  const supplierPages: MetadataRoute.Sitemap = suppliers.map((s) => ({
    url: `${base}/suppliers/${s.slug}`,
    lastModified: s.updatedAt,
    priority: 0.7,
  }));

  return [...staticPages, ...brandPages, ...equipmentPages, ...partPages, ...supplierPages];
}
