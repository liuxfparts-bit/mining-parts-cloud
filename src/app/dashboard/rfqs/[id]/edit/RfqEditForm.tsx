"use client";

import Link from "next/link";
import { useFormState, useFormStatus } from "react-dom";
import type { RfqEditState } from "./actions";

export type RfqEditItem = {
  id: number;
  seq: number;
  brandName: string;
  equipmentModel: string;
  productName: string;
  partNumber: string;
  quantity: number;
  unit: string;
  description: string;
};

export type RfqEditInitial = {
  title: string;
  deliveryDate: string;
  deliveryLocation: string;
  incoterm: string;
  items: RfqEditItem[];
};

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
    >
      {pending ? "保存中…" : "保存修改"}
    </button>
  );
}

const inputClass =
  "w-full rounded border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-blue-500";
const labelClass = "mb-1 block text-xs text-gray-500";

export default function RfqEditForm({
  rfqId,
  action,
  initial,
}: {
  rfqId: number;
  action: (state: RfqEditState, formData: FormData) => Promise<RfqEditState>;
  initial: RfqEditInitial;
}) {
  const [state, formAction] = useFormState(action, {});

  return (
    <form action={formAction} className="space-y-5">
      {state.error && (
        <div className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm leading-5 text-red-700">
          {state.error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div>
          <label className={labelClass} htmlFor="rfq-title">
            询价标题 <span className="text-red-500">*</span>
          </label>
          <input
            id="rfq-title"
            name="title"
            defaultValue={initial.title}
            required
            maxLength={200}
            className={inputClass}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="rfq-delivery-date">
            期望交期
          </label>
          <input
            id="rfq-delivery-date"
            name="deliveryDate"
            type="date"
            defaultValue={initial.deliveryDate}
            className={inputClass}
          />
          <p className="mt-1 text-[10px] text-gray-400">留空表示不限定期望交期。</p>
        </div>
        <div>
          <label className={labelClass} htmlFor="rfq-delivery-location">
            交货地点
          </label>
          <input
            id="rfq-delivery-location"
            name="deliveryLocation"
            defaultValue={initial.deliveryLocation}
            maxLength={200}
            className={inputClass}
          />
        </div>
        <div>
          <label className={labelClass} htmlFor="rfq-incoterm">
            贸易条款
          </label>
          <input
            id="rfq-incoterm"
            name="incoterm"
            defaultValue={initial.incoterm}
            maxLength={50}
            placeholder="FOB / CIF / EXW"
            className={inputClass}
          />
        </div>
      </div>

      <div>
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-bold text-gray-900">采购明细</h2>
          <p className="text-[11px] text-gray-400">本轮仅编辑现有 Item，不新增、不删除明细。</p>
        </div>
        <div className="space-y-3">
          {initial.items.map((item) => {
            const prefix = `item_${item.id}_`;
            return (
              <div key={item.id} className="rounded-lg border border-gray-200 bg-gray-50/50 p-3 sm:p-4">
                <div className="mb-3 flex items-center gap-2">
                  <span className="rounded bg-gray-200 px-2 py-0.5 text-[11px] font-bold text-gray-700">
                    Item {item.seq}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <label className={labelClass} htmlFor={`${prefix}partNumber`}>
                      配件件号
                    </label>
                    <input
                      id={`${prefix}partNumber`}
                      name={`${prefix}partNumber`}
                      defaultValue={item.partNumber}
                      className={`${inputClass} font-mono`}
                      placeholder="留空则至少填写名称或品牌"
                    />
                  </div>
                  <div>
                    <label className={labelClass} htmlFor={`${prefix}productName`}>
                      配件名称
                    </label>
                    <input
                      id={`${prefix}productName`}
                      name={`${prefix}productName`}
                      defaultValue={item.productName}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label className={labelClass} htmlFor={`${prefix}brandName`}>
                      品牌
                    </label>
                    <input
                      id={`${prefix}brandName`}
                      name={`${prefix}brandName`}
                      defaultValue={item.brandName}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label className={labelClass} htmlFor={`${prefix}equipmentModel`}>
                      适用设备 / 型号
                    </label>
                    <input
                      id={`${prefix}equipmentModel`}
                      name={`${prefix}equipmentModel`}
                      defaultValue={item.equipmentModel}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label className={labelClass} htmlFor={`${prefix}quantity`}>
                      采购数量 <span className="text-red-500">*</span>
                    </label>
                    <input
                      id={`${prefix}quantity`}
                      name={`${prefix}quantity`}
                      type="number"
                      min={1}
                      step={1}
                      defaultValue={item.quantity}
                      required
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <label className={labelClass} htmlFor={`${prefix}unit`}>
                      单位 <span className="text-red-500">*</span>
                    </label>
                    <input
                      id={`${prefix}unit`}
                      name={`${prefix}unit`}
                      defaultValue={item.unit}
                      required
                      maxLength={30}
                      className={inputClass}
                      placeholder="pcs / 套 / 件"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className={labelClass} htmlFor={`${prefix}description`}>
                      明细说明
                    </label>
                    <input
                      id={`${prefix}description`}
                      name={`${prefix}description`}
                      defaultValue={item.description}
                      maxLength={500}
                      className={inputClass}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 pt-4">
        <p className="text-[11px] leading-5 text-gray-400">
          保存时服务端会重新校验归属、询价状态、报价和邀请参与情况；条件不再满足会拒绝保存。
        </p>
        <div className="flex items-center gap-2">
          <Link
            href={`/dashboard/rfqs/${rfqId}`}
            className="rounded border border-gray-300 bg-white px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
          >
            取消
          </Link>
          <SubmitButton />
        </div>
      </div>
    </form>
  );
}
