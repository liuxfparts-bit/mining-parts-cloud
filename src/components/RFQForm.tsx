"use client";

import { useFormState, useFormStatus } from "react-dom";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { createRFQ } from "@/app/actions";
import { Send, Loader2, X, Upload, Plus, Trash2, FileSpreadsheet, AlertTriangle, ChevronDown, Download } from "lucide-react";
import { useRef, useState } from "react";
import * as XLSX from "xlsx";
import {
  loadWorkbook,
  parseWorkbook,
  parseSheet,
  getHeaderCells,
  type FieldMapping,
  type FieldMappingInfo,
  type ExtraColumn,
  type ParsedRow,
  type SheetMeta,
} from "@/lib/excel";

const initialState = { error: "" };

const BUYER_TEMPLATE_FILE_NAME = "矿配云采购询价模板.xlsx";
const BUYER_TEMPLATE_URL = `/templates/${encodeURIComponent(BUYER_TEMPLATE_FILE_NAME)}`;

function isPristineEmptyItem(item: RFQItemForm): boolean {
  return (
    item.brandName === "" &&
    item.equipmentModel === "" &&
    item.productName === "" &&
    item.partNumber === "" &&
    item.quantity === "1" &&
    item.unit === "pcs" &&
    item.description === "" &&
    item.images.length === 0
  );
}

function SubmitButton({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending} className="bg-accent text-ink hover:bg-[#d49215]">
      {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Send className="mr-2 h-4 w-4" />}
      {pending ? "提交中..." : label}
    </Button>
  );
}

/** 单个 Item 的图片上传（受控组件） */
function ItemImageUploader({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  async function onFiles(files: FileList | null) {
    if (!files) return;
    setErr("");
    const list = Array.from(files);
    if (value.length + list.length > 5) {
      setErr("最多上传 5 张");
      return;
    }
    for (const f of list) {
      if (!["image/jpeg", "image/png", "image/webp"].includes(f.type)) {
        setErr(`文件 ${f.name} 格式不支持，仅 jpg/png/webp`);
        return;
      }
      if (f.size > 5 * 1024 * 1024) {
        setErr(`文件 ${f.name} 超过 5MB`);
        return;
      }
    }
    setUploading(true);
    const done: string[] = [];
    for (const f of list) {
      try {
        const fd = new FormData();
        fd.append("file", f);
    fd.append("scope", "rfq-image");
        const r = await fetch("/api/upload", { method: "POST", body: fd, credentials: "include" });
        if (r.status === 401) {
          setErr("登录已失效，即将跳转登录…");
          setTimeout(() => (location.href = "/login?redirect=/rfq/create"), 1500);
          return;
        }
        const j = await r.json();
        if (!r.ok || !j.success) throw new Error(j.message || "上传失败");
        done.push(j.url);
      } catch (e: any) {
        setErr(e.message || "上传失败，请重试");
      }
    }
    if (done.length) onChange([...value, ...done]);
    setUploading(false);
    if (inputRef.current) inputRef.current.value = "";
  }

  function remove(i: number) {
    onChange(value.filter((_, idx) => idx !== i));
  }

  return (
    <div>
      <div
        onClick={() => inputRef.current?.click()}
        className="border-2 border-dashed rounded p-4 text-center cursor-pointer hover:bg-slate-50">
        {uploading ? <Loader2 className="mx-auto h-5 w-5 animate-spin" /> : <Upload className="mx-auto h-5 w-5 text-muted" />}
        <p className="text-sm text-muted mt-1">点击上传图片 / 图纸（jpg/png/webp，单张≤5MB，最多5张）</p>
      </div>
      <input ref={inputRef} type="file" accept="image/jpeg,image/png,image/webp" multiple
        className="hidden" onChange={(e) => onFiles(e.target.files)} />
      {err && <p className="text-red-500 text-xs mt-2">{err}</p>}
      {value.length > 0 && (
        <div className="grid grid-cols-5 gap-2 mt-3">
          {value.map((u, i) => (
            <div key={u} className="relative border rounded p-1">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={u} alt="" className="w-full h-16 object-cover" />
              <button type="button" onClick={() => remove(i)}
                className="absolute -top-1 -right-1 bg-red-500 text-white rounded-full w-5 h-5 text-xs">
                <X className="w-3 h-3 m-auto" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

type RFQItemForm = {
  brandName: string;
  equipmentModel: string;
  productName: string;
  partNumber: string;
  quantity: string;
  unit: string;
  description: string;
  images: string[];
};

type RFQPrefill = {
  partNumber?: string;
  brandName?: string;
  equipmentModel?: string;
  productName?: string;
};

const emptyItem = (prefill: RFQPrefill = {}): RFQItemForm => ({
  brandName: prefill.brandName || "",
  equipmentModel: prefill.equipmentModel || "",
  productName: prefill.productName || "",
  partNumber: prefill.partNumber || "",
  quantity: "1",
  unit: "pcs",
  description: "",
  images: [],
});

export type RFQFormTarget = {
  supplierSlug: string;
  supplierName: string;
  productId: number | null;
  partNumber: string | null;
};

export default function RFQForm({
  defaultPart,
  defaultBrand,
  defaultEquipment,
  defaultProductName,
  defaultTitle,
  target,
}: {
  defaultPart?: string;
  defaultBrand?: string;
  defaultEquipment?: string;
  defaultProductName?: string;
  defaultTitle?: string;
  target?: RFQFormTarget | null;
}) {
  const [state, formAction] = useFormState(createRFQ, initialState);
  const [items, setItems] = useState<RFQItemForm[]>([
    emptyItem({
      partNumber: defaultPart,
      brandName: defaultBrand,
      equipmentModel: defaultEquipment,
      productName: defaultProductName,
    }),
  ]);

  // ===== Excel 批量导入 =====
  const [excel, setExcel] = useState<{
    wb: XLSX.WorkBook;
    sheets: SheetMeta[];
    sel: string;
    headerRow: number;
    mapping: FieldMapping;
    mappingInfo: Record<string, FieldMappingInfo>;
    extraColumns: ExtraColumn[];
    colSamples: Record<number, string[]>;
    parsed: ParsedRow[];
    fileName: string;
  } | null>(null);
  const excelInputRef = useRef<HTMLInputElement>(null);
  const [excelErr, setExcelErr] = useState("");

  function reparse(s: typeof excel) {
    if (!s) return;
    const parsed = parseSheet(s.wb, s.sel, s.headerRow, s.mapping);
    setExcel({ ...s, parsed });
  }

  async function onExcelFile(file: File) {
    setExcelErr("");
    try {
      const buf = await file.arrayBuffer();
      const wb = loadWorkbook(buf);
      const meta = parseWorkbook(wb);
      if (meta.sheets.length === 0) {
        setExcelErr("无法读取该文件，请确认是 .xlsx / .xls / .csv 格式");
        return;
      }
      const sel = meta.defaultSheet;
      const def = meta.sheets.find((s) => s.name === sel) || meta.sheets[0];
      const s = {
        wb,
        sheets: meta.sheets,
        sel: def.name,
        headerRow: def.headerRow,
        mapping: def.mapping,
        mappingInfo: def.mappingInfo || {},
        extraColumns: def.extraColumns || [],
        colSamples: def.colSamples || {},
        parsed: [] as ParsedRow[],
        fileName: file.name,
      };
      s.parsed = parseSheet(s.wb, s.sel, s.headerRow, s.mapping);
      setExcel(s);
    } catch (e: any) {
      console.error("【Excel 解析失败】:", e);
      setExcelErr("Excel 解析失败：" + (e?.message || "文件格式不支持"));
    }
  }

  function confirmImport() {
    if (!excel) return;
    if (excel.mapping.productName === undefined || excel.mapping.quantity === undefined) {
      setExcelErr("请先完成「配件名称」和「数量」两列的字段映射，再确认导入。");
      return;
    }
    if (excel.parsed.some((r) => r.errors.length > 0)) {
      setExcelErr("存在空必填项或无效数量，请按预览中的行号修正 Excel 后重新上传；错误行不会以默认数量导入。");
      return;
    }
    const validRows = excel.parsed.filter(
      (r) => r.productName.trim() !== "" && r.quantity !== null && r.quantity > 0
    );
    const newItems: RFQItemForm[] = validRows.map((r) => ({
      brandName: r.brandName,
      equipmentModel: r.equipmentModel,
      productName: r.productName,
      partNumber: r.partNumber,
      quantity: String(r.quantity),
      unit: r.unit || "pcs",
      description: r.description,
      images: [],
    }));
    if (newItems.length === 0) {
      setExcelErr("没有可导入的有效明细，请检查 Excel 内容后重新上传。");
      return;
    }
    // 首次进入页面时存在一条空白占位明细；导入标准模板时直接替换，避免多出空 Item。
    const baseItems = items.length === 1 && isPristineEmptyItem(items[0]) ? [] : items;
    const merged = [...baseItems, ...newItems].slice(0, 1000);
    const truncated = baseItems.length + newItems.length > 1000;
    setItems(merged);
    setExcel(null);
    if (excelInputRef.current) excelInputRef.current.value = "";
    setExcelErr(truncated ? "最多 1000 条明细，已截断超出部分" : "");
  }

  function update(i: number, patch: Partial<RFQItemForm>) {
    setItems(items.map((it, idx) => (idx === i ? { ...it, ...patch } : it)));
  }

  function addItem() {
    if (items.length >= 1000) return;
    setItems([...items, emptyItem()]);
  }

  function removeItem(i: number) {
    if (items.length <= 1) return;
    setItems(items.filter((_, idx) => idx !== i));
  }

  return (
    <form action={formAction} className="bg-white border border-line rounded-lg p-8 space-y-6">
      {/* 采购标题 */}
      <div>
        <h3 className="text-sm font-bold text-muted mb-3 uppercase tracking-wide">询价单信息</h3>
        <div>
          <label className="block text-xs font-bold mb-1">采购标题 *</label>
          <Input name="title" required defaultValue={defaultTitle} placeholder="例如：Sandvik LS190 液压泵及配件采购" />
          <p className="text-xs text-muted mt-1">一条询价单可包含多个采购明细，供应商将逐项报价</p>
        </div>
        {target ? (
          <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-3">
            <label className="block text-xs font-bold mb-1">询价对象 *</label>
            <p className="text-sm font-medium text-slate-800">定向给：{target.supplierName}</p>
            {target.partNumber && (
              <p className="mt-0.5 text-xs text-slate-500">
                产品件号：<span className="font-mono">{target.partNumber}</span>
              </p>
            )}
            <p className="mt-1 text-xs leading-5 text-muted">
              仅该供应商可见并进入其待报价列表，不进入询价大厅，也不对全平台供应商广播。
            </p>
            <input type="hidden" name="visibility" value="MATCHED_SUPPLIERS" />
            <input type="hidden" name="targetSupplier" value={target.supplierSlug} />
            {target.productId && <input type="hidden" name="targetProduct" value={target.productId} />}
            {target.partNumber && <input type="hidden" name="targetPartNumber" value={target.partNumber} />}
          </div>
        ) : (
          <div className="mt-4">
            <label className="block text-xs font-bold mb-1">可见范围 *</label>
            <select name="visibility" defaultValue="PUBLIC" className="w-full border border-line rounded-md px-3 py-2 text-sm bg-white">
              <option value="PUBLIC">公开询价 — 询价大厅及所有供应商可见</option>
              <option value="MATCHED_SUPPLIERS">匹配供应商 — 仅系统匹配或受邀供应商可见</option>
              <option value="PRIVATE">私密询价 — 仅本企业采购成员和管理员可见</option>
            </select>
            <p className="text-xs text-muted mt-1">私密询价不会出现在询价大厅、设备页或供应商待报价列表。</p>
          </div>
        )}
      </div>

      {/* 采购明细（多 Item） */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-bold text-muted uppercase tracking-wide">采购需求（可添加多条明细）</h3>
          <div className="flex items-center gap-2">
            <a
              href={BUYER_TEMPLATE_URL}
              download={BUYER_TEMPLATE_FILE_NAME}
              className="text-xs flex items-center gap-1 text-slate-700 border border-slate-300 bg-white rounded px-2.5 py-1.5 hover:bg-slate-50">
              <Download className="w-3.5 h-3.5" /> 下载询价模板
            </a>
            <input
              ref={excelInputRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onExcelFile(f);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              onClick={() => excelInputRef.current?.click()}
              className="text-xs flex items-center gap-1 text-blue-600 border border-blue-200 bg-blue-50 rounded px-2.5 py-1.5 hover:bg-blue-100">
              <FileSpreadsheet className="w-3.5 h-3.5" /> 批量导入 Excel
            </button>
          </div>
        </div>

        {/* Excel 导入面板 */}
        {excel && (
          <div className="border-2 border-blue-200 rounded-lg p-4 mb-4 bg-blue-50/40">
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-sm font-bold text-blue-700">Excel 导入预览：{excel.fileName}</h4>
              <button type="button" onClick={() => { setExcel(null); setExcelErr(""); }}
                className="text-xs text-muted hover:text-red-500">关闭</button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3">
              <div>
                <label className="block text-xs font-bold mb-1">Sheet</label>
                <select
                  value={excel.sel}
                  onChange={(e) => {
                    const ns = { ...excel, sel: e.target.value };
                    const meta = excel.sheets.find((s) => s.name === e.target.value);
                    if (meta) {
                      ns.headerRow = meta.headerRow;
                      ns.mapping = meta.mapping;
                      ns.mappingInfo = meta.mappingInfo || {};
                      ns.extraColumns = meta.extraColumns || [];
                      ns.colSamples = meta.colSamples || {};
                    }
                    reparse(ns);
                  }}
                  className="flex h-9 w-full rounded-md border border-[#dce2e6] bg-white px-2 py-1 text-sm">
                  {excel.sheets.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name}（表头第 {s.headerRow} 行，命中 {s.confidence} 字段）
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold mb-1">表头行</label>
                <div className="flex items-center gap-1">
                  <button type="button"
                    onClick={() => reparse({ ...excel, headerRow: Math.max(1, excel.headerRow - 1) })}
                    className="border rounded px-2 h-9 bg-white">-</button>
                  <Input
                    type="number" min={1}
                    value={excel.headerRow}
                    onChange={(e) => reparse({ ...excel, headerRow: Math.max(1, parseInt(e.target.value) || 1) })}
                    className="h-9 text-center w-16" />
                  <button type="button"
                    onClick={() => reparse({ ...excel, headerRow: excel.headerRow + 1 })}
                    className="border rounded px-2 h-9 bg-white">+</button>
                </div>
              </div>
              <div className="md:col-span-1">
                <label className="block text-xs font-bold mb-1">已识别 {excel.parsed.length} 行，错误 {excel.parsed.filter((r) => r.errors.length).length} 行</label>
                <div className="text-xs text-muted">预览可直接调整，确认后填入下方明细</div>
              </div>
            </div>

            {/* 字段映射（智能识别 + 置信度 + 列数据预览） */}
            <div className="mb-3">
              <label className="block text-xs font-bold mb-2">字段映射（智能识别，可手动修正）</label>
              <div className="space-y-1.5">
                {(
                  [
                    ["brandName", "品牌"],
                    ["equipmentModel", "设备型号"],
                    ["productName", "配件名称"],
                    ["partNumber", "件号"],
                    ["quantity", "数量"],
                    ["unit", "单位"],
                    ["description", "描述"],
                  ] as [keyof FieldMapping, string][]
                ).map(([field, label]) => {
                  const cols = getHeaderCells(excel.wb, excel.sel, excel.headerRow);
                  const info = excel.mappingInfo?.[field];
                  const mappedCol = excel.mapping[field];
                  const samples = mappedCol !== undefined ? excel.colSamples?.[mappedCol] || [] : [];
                  const conf = info?.confidence || "NONE";
                  const confBadge =
                    conf === "HIGH" ? (
                      <span className="text-[10px] text-green-700 bg-green-50 border border-green-200 rounded px-1.5 py-0.5 whitespace-nowrap">✓ 高置信度</span>
                    ) : conf === "MEDIUM" ? (
                      <span className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5 whitespace-nowrap" title={info?.reason}>⚠ 中置信度，请确认</span>
                    ) : conf === "LOW" ? (
                      <span className="text-[10px] text-orange-700 bg-orange-50 border border-orange-200 rounded px-1.5 py-0.5 whitespace-nowrap" title={info?.reason}>低置信度</span>
                    ) : (
                      <span className="text-[10px] text-gray-400 bg-gray-50 border border-gray-200 rounded px-1.5 py-0.5 whitespace-nowrap">未识别</span>
                    );
                  return (
                    <div key={field}
                      className="grid grid-cols-[80px_auto_1fr_auto] md:grid-cols-[110px_auto_200px_1fr] gap-2 items-center bg-white border border-slate-200 rounded px-2 py-1.5">
                      <span className="text-xs font-bold text-muted">{label}</span>
                      {confBadge}
                      <select
                        value={mappedCol === undefined ? -1 : mappedCol}
                        onChange={(e) => {
                          const v = parseInt(e.target.value);
                          const mapping = { ...excel.mapping };
                          if (v === -1) delete mapping[field];
                          else mapping[field] = v;
                          reparse({ ...excel, mapping });
                        }}
                        className="flex h-7 w-full rounded-md border border-[#dce2e6] bg-white px-1.5 text-xs">
                        <option value={-1}>— 不导入 —</option>
                        {cols.map((c, ci) => (
                          <option key={ci} value={ci}>列{ci + 1}: {c || "（空）"}</option>
                        ))}
                      </select>
                      <div className="text-[10px] text-gray-400 truncate text-right md:text-left" title={samples.join(" ｜ ")}>
                        {samples.length > 0 ? samples.join(" ｜ ") : (mappedCol !== undefined ? "（该列无数据）" : "未映射")}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 附加采购信息（单价/总计/货期/来源等，保留但不进入 RFQItem） */}
            {excel.extraColumns.length > 0 && (
              <div className="mb-3 bg-slate-50 border border-slate-200 rounded p-3">
                <label className="block text-xs font-bold mb-1.5 text-gray-600">
                  附加采购信息（当前版本不进入采购明细，原始数据完整保留）
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {excel.extraColumns.map((ec) => (
                    <span key={ec.col} className="text-[11px] bg-white border border-slate-200 rounded px-2 py-1">
                      {ec.kind === "SEQ" ? (
                        <span className="text-gray-400">列{ec.col + 1} {ec.header}（序号，自动忽略）</span>
                      ) : (
                        <span>
                          <span className="font-medium">列{ec.col + 1} {ec.header}</span>
                          <span className="text-gray-400"> {ec.note}</span>
                          {ec.samples.length > 0 && (
                            <span className="text-gray-500 font-mono">：{ec.samples.join(" / ")}</span>
                          )}
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* 错误提示 */}
            {(() => {
              const errs = excel.parsed.flatMap((r) => r.errors.map((e) => `${r.rowNum} 行：${e}`));
              return errs.length > 0 ? (
                <div className="mb-3 bg-amber-50 border border-amber-200 rounded p-3 text-xs text-amber-700 space-y-0.5 max-h-24 overflow-auto">
                  <p className="font-bold flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> 以下行需修正后才能导入（请按行号修改 Excel 并重新上传）：</p>
                  {errs.slice(0, 20).map((e, i) => <p key={i}>{e}</p>)}
                  {errs.length > 20 && <p>…共 {errs.length} 条</p>}
                </div>
              ) : null;
            })()}

            {/* 预览表格 */}
            <div className="overflow-x-auto bg-white border rounded-lg mb-3 max-h-72 overflow-y-auto">
              <table className="w-full text-xs min-w-[560px]">
                <thead className="sticky top-0 bg-slate-100">
                  <tr>
                    <th className="p-2 text-left">#</th>
                    <th className="p-2 text-left">品牌</th>
                    <th className="p-2 text-left">设备型号</th>
                    <th className="p-2 text-left">配件名称</th>
                    <th className="p-2 text-left">件号</th>
                    <th className="p-2 text-left">数量</th>
                    <th className="p-2 text-left">单位</th>
                    <th className="p-2 text-left">描述</th>
                  </tr>
                </thead>
                <tbody>
                  {excel.parsed.map((r) => (
                    <tr key={r.rowNum} className={r.errors.length ? "bg-red-50" : "border-t"}>
                      <td className="p-2">{r.rowNum}</td>
                      <td className="p-2">{r.brandName}</td>
                      <td className="p-2">{r.equipmentModel}</td>
                      <td className="p-2">{r.productName}</td>
                      <td className="p-2 font-mono">{r.partNumber}</td>
                      <td className="p-2">{r.quantity ?? <span className="text-red-500">—</span>}</td>
                      <td className="p-2">{r.unit}</td>
                      <td className="p-2 text-muted max-w-[140px] truncate">{r.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* 导入前最终确认 */}
            {(() => {
              const mappedFields = (Object.keys(excel.mappingInfo) as (keyof FieldMapping)[])
                .filter((f) => excel.mappingInfo[f]?.confidence !== "NONE" && excel.mappingInfo[f]?.excelCol != null)
                .map((f) => excel.mappingInfo[f].label);
              const unmappedFields = (Object.keys(excel.mappingInfo) as (keyof FieldMapping)[])
                .filter((f) => excel.mappingInfo[f]?.confidence === "NONE")
                .map((f) => excel.mappingInfo[f].label);
              const errCount = excel.parsed.filter((r) => r.errors.length).length;
              const requiredMappingMissing =
                excel.mapping.productName === undefined || excel.mapping.quantity === undefined;
              return (
                <div className="mb-3 bg-white border border-slate-200 rounded p-3">
                  <p className="text-xs font-bold mb-1.5">导入前确认</p>
                  <p className="text-xs text-gray-700">共 <span className="font-bold">{excel.parsed.length}</span> 条采购明细（错误 {errCount} 条）</p>
                  {(errCount > 0 || requiredMappingMissing) && (
                    <p className="text-xs font-medium text-red-600 mt-1">
                      {requiredMappingMissing
                        ? "必须完成「配件名称」和「数量」字段映射后才能导入。"
                        : "存在空配件名称、空数量或无效数量；请修正后重新上传，当前不能确认导入。"}
                    </p>
                  )}
                  <p className="text-xs text-gray-600 mt-1">
                    已自动识别：
                    {mappedFields.length > 0 ? (
                      <span className="text-green-700 font-medium"> ✓ {mappedFields.join("、")}</span>
                    ) : <span className="text-gray-400"> 无</span>}
                  </p>
                  <p className="text-xs text-gray-600 mt-0.5">
                    未映射：
                    {unmappedFields.length > 0 ? (
                      <span className="text-amber-700"> {unmappedFields.join("、")}</span>
                    ) : <span className="text-gray-400"> 无</span>}
                    {unmappedFields.includes("单位") && <span className="text-gray-400">（默认 pcs）</span>}
                  </p>
                  {excel.extraColumns.length > 0 && (
                    <p className="text-xs text-gray-600 mt-0.5">
                      附加字段：<span className="text-gray-500">{excel.extraColumns.length} 列（单价/总计/货期/来源等，不进入明细）</span>
                    </p>
                  )}
                  <p className="text-[10px] text-gray-400 mt-1">确认后填入下方明细，您仍可逐条修改，最后点击「发布询价」才会正式创建 RFQ。</p>
                </div>
              );
            })()}

            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm"
                onClick={() => { setExcel(null); setExcelErr(""); }}>返回调整</Button>
              <Button
                type="button"
                size="sm"
                className="bg-accent text-ink disabled:opacity-50 disabled:cursor-not-allowed"
                disabled={
                  excel.parsed.some((r) => r.errors.length > 0) ||
                  excel.mapping.productName === undefined ||
                  excel.mapping.quantity === undefined
                }
                onClick={confirmImport}>
                确认导入 {excel.parsed.length} 条到明细
              </Button>
            </div>
          </div>
        )}

        {excelErr && <p className="text-red-500 text-xs mb-3">{excelErr}</p>}

        <div className="space-y-4">
          {items.map((it, i) => {
            const fixedTargetItem = Boolean(target?.productId) && i === 0;
            return (
            <div key={i} className="border border-line rounded-lg p-4 relative">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-bold bg-slate-100 rounded px-2 py-0.5">Item {i + 1}</span>
                {items.length > 1 && (
                  <button type="button" onClick={() => removeItem(i)}
                    className="text-red-500 text-xs flex items-center gap-1">
                    <Trash2 className="w-3.5 h-3.5" /> 删除该明细
                  </button>
                )}
              </div>
              {fixedTargetItem && (
                <p className="mb-3 rounded border border-blue-100 bg-blue-50 px-2.5 py-1.5 text-[11px] leading-5 text-blue-700">
                  该明细的供应商、件号和产品名称由服务端按公开产品记录锁定，仅可修改数量、单位、设备型号和描述。
                </p>
              )}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold mb-1">品牌</label>
                  <Input value={it.brandName} placeholder="Sandvik / CAT / JOY" readOnly={fixedTargetItem}
                    className={fixedTargetItem ? "bg-slate-50 text-slate-500" : undefined}
                    onChange={(e) => update(i, { brandName: e.target.value })} />
                </div>
                <div>
                  <label className="block text-xs font-bold mb-1">设备型号</label>
                  <Input value={it.equipmentModel} placeholder="LS190 / CL210 / 10SC32"
                    onChange={(e) => update(i, { equipmentModel: e.target.value })} />
                </div>
                <div>
                  <label className="block text-xs font-bold mb-1">配件名称 *</label>
                  <Input value={it.productName} placeholder="例如：主液压泵" readOnly={fixedTargetItem}
                    className={fixedTargetItem ? "bg-slate-50 text-slate-500" : undefined}
                    onChange={(e) => update(i, { productName: e.target.value })} />
                </div>
                <div>
                  <label className="block text-xs font-bold mb-1">件号</label>
                  <Input value={it.partNumber} placeholder="例如 100256099" readOnly={fixedTargetItem}
                    className={`font-mono ${fixedTargetItem ? "bg-slate-50 text-slate-500" : ""}`}
                    onChange={(e) => update(i, { partNumber: e.target.value })} />
                </div>
                <div>
                  <label className="block text-xs font-bold mb-1">数量 *</label>
                  <Input value={it.quantity} type="number" min="1"
                    onChange={(e) => update(i, { quantity: e.target.value })} />
                </div>
                <div>
                  <label className="block text-xs font-bold mb-1">单位</label>
                  <select value={it.unit}
                    onChange={(e) => update(i, { unit: e.target.value })}
                    className="flex h-10 w-full rounded-md border border-[#dce2e6] bg-white px-3 py-2 text-sm">
                    <option value="pcs">件 / PCS</option>
                    <option value="set">套 / SET</option>
                    <option value="kg">公斤 / KG</option>
                    <option value="m">米 / M</option>
                    <option value="unit">台 / UNIT</option>
                    <option value="lot">批 / LOT</option>
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label className="block text-xs font-bold mb-1">产品描述</label>
                  <textarea
                    value={it.description}
                    rows={2}
                    placeholder="规格、材质、替代要求等（选填）"
                    onChange={(e) => update(i, { description: e.target.value })}
                    className="flex min-h-[60px] w-full rounded-md border border-[#dce2e6] bg-white px-3 py-2 text-sm placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  />
                </div>
                <div className="md:col-span-2">
                  <label className="block text-xs font-bold mb-1">产品图片 / 图纸（选填）</label>
                  <ItemImageUploader value={it.images} onChange={(v) => update(i, { images: v })} />
                </div>
              </div>
            </div>
            );
          })}
        </div>
        <button type="button" onClick={addItem}
          className="mt-3 w-full border-2 border-dashed border-[#dce2e6] rounded-lg py-3 text-sm text-muted hover:bg-slate-50 flex items-center justify-center gap-1">
          <Plus className="w-4 h-4" /> 添加采购明细
        </button>
      </div>

      {/* 隐藏提交 items */}
      <input type="hidden" name="items" value={JSON.stringify(items)} />

      {/* 报价截止时间 */}
      <div>
        <h3 className="text-sm font-bold text-muted mb-3 uppercase tracking-wide">报价截止</h3>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-bold mb-1">报价截止日期时间（可选）</label>
            <Input name="deadlineLocal" type="datetime-local" />
          </div>
          <div>
            <label className="block text-xs font-bold mb-1">截止时间时区</label>
            <select
              name="deadlineTimeZone"
              defaultValue="Asia/Shanghai"
              className="flex h-10 w-full rounded-md border border-[#dce2e6] bg-white px-3 py-2 text-sm"
            >
              <option value="Asia/Shanghai">北京时间 Asia/Shanghai (UTC+8)</option>
              <option value="Europe/Moscow">莫斯科时间 Europe/Moscow (UTC+3)</option>
              <option value="UTC">协调世界时 UTC</option>
            </select>
          </div>
          <p className="text-xs text-slate-500 md:pt-6">
            留空表示不设置截止时间；设置后以服务端校验和数据库时钟为准，截止时刻及之后不能提交或重报报价。
          </p>
        </div>
      </div>

      {/* 物流条款 */}
      <div>
        <h3 className="text-sm font-bold text-muted mb-3 uppercase tracking-wide">物流条款</h3>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-bold mb-1">期望交货日期</label>
            <Input name="deliveryDate" type="date" />
          </div>
          <div>
            <label className="block text-xs font-bold mb-1">交货地点</label>
            <Input name="deliveryLocation" placeholder="例如：山西朔州" />
          </div>
          <div>
            <label className="block text-xs font-bold mb-1">贸易条款</label>
            <select name="incoterm" className="flex h-10 w-full rounded-md border border-[#dce2e6] bg-white px-3 py-2 text-sm">
              <option value="">选择贸易条款</option>
              <option value="EXW">EXW 工厂交货</option>
              <option value="FOB">FOB 船上交货</option>
              <option value="CIF">CIF 成本+保险+运费</option>
              <option value="DDP">DDP 完税后交货</option>
            </select>
          </div>
        </div>
      </div>

      {/* 联系方式 */}
      <div>
        <h3 className="text-sm font-bold text-muted mb-3 uppercase tracking-wide">联系方式</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-bold mb-1">联系人 *</label>
            <Input name="contactName" required placeholder="姓名" />
          </div>
          <div>
            <label className="block text-xs font-bold mb-1">电话 *</label>
            <Input name="contactPhone" required placeholder="手机 / 座机" />
          </div>
          <div>
            <label className="block text-xs font-bold mb-1">Email</label>
            <Input name="contactEmail" type="email" placeholder="your@email.com" />
          </div>
          <div>
            <label className="block text-xs font-bold mb-1">WhatsApp</label>
            <Input name="whatsapp" placeholder="+86 ..." />
          </div>
        </div>
      </div>

      {state.error && (
        <p className="text-red-500 text-sm">{state.error}</p>
      )}

      <div className="flex justify-end gap-3 pt-4 border-t border-line">
        <Button type="button" variant="outline" onClick={() => history.back()}>取消</Button>
        <SubmitButton label={target ? "发送给该供应商" : "发布询价"} />
      </div>
    </form>
  );
}
