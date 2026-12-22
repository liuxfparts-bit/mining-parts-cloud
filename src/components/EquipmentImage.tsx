"use client";

import { useEffect, useState } from "react";

interface EquipmentImageProps {
  src?: string | null;
  alt: string;
  label: string;
  className?: string;
}

/**
 * 设备图片容错：
 *  1. 服务端已优先传入真实存在的 /uploads 或 /home-assets 地址；
 *  2. 图片直接渲染在白底容器中，失败时才显示品牌/型号占位，避免缓存图片早于 hydration 加载导致 onLoad 丢失后永久透明；
 *  3. 仅保留有限次数的 onError fallback，不无限重试。
 *
 * 不修改数据库 imageUrl，也不使用未核对的其他图片。
 */
function buildCandidates(src?: string | null): string[] {
  if (!src) return [];
  const candidates = [src];
  try {
    const pathname = src.startsWith("http://") || src.startsWith("https://")
      ? new URL(src).pathname
      : src;
    if (pathname.startsWith("/uploads/")) {
      const basename = pathname.slice("/uploads/".length).split("/").pop();
      if (basename) candidates.push(`/home-assets/${basename}`);
    }
  } catch {
    // Malformed URL: only the original URL is attempted.
  }
  return candidates;
}

export default function EquipmentImage({ src, alt, label, className }: EquipmentImageProps) {
  const candidates = buildCandidates(src);
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState(!src);

  useEffect(() => {
    setIndex(0);
    setFailed(!src);
  }, [src]);

  const currentSrc = candidates[index];

  if (!src || failed || !currentSrc) {
    return (
      <div
        className={`absolute inset-0 flex items-center justify-center bg-gradient-to-br from-[#35444c] to-[#17222a] p-4 text-center text-sm font-bold text-white ${className || ""}`}
      >
        <span>{label}</span>
      </div>
    );
  }

  return (
    <div className="absolute inset-0 overflow-hidden bg-white">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={currentSrc}
        alt={alt}
        className={className || "absolute inset-0 h-full w-full object-cover"}
        onError={() => {
          if (index + 1 < candidates.length) setIndex(index + 1);
          else setFailed(true);
        }}
      />
    </div>
  );
}
