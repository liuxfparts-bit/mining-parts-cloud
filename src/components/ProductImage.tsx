import EquipmentImage from "@/components/EquipmentImage";

export default function ProductImage({
  src,
  alt,
  badge,
  label = "暂无产品图片",
  note,
  className = "aspect-[4/3]",
}: {
  src?: string | null;
  alt: string;
  badge?: string;
  label?: string;
  note?: string;
  className?: string;
}) {
  return (
    <div className="min-w-0">
      <div className={`relative overflow-hidden rounded-lg border border-line bg-gray-50 ${className}`}>
        <EquipmentImage
          src={src}
          alt={alt}
          label={label}
          className="absolute inset-0 h-full w-full object-contain p-2"
        />
        {src && badge && (
          <span className="absolute left-1.5 top-1.5 z-10 whitespace-nowrap rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium leading-4 text-white">
            {badge}
          </span>
        )}
      </div>
      {note && <p className="mt-2 text-xs leading-5 text-muted">{note}</p>}
    </div>
  );
}
