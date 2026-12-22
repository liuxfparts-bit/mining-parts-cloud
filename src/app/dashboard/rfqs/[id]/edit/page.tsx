import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getRfqEditPolicy } from "@/lib/rfq-edit-policy";
import RfqEditForm from "./RfqEditForm";
import { updateMyRfq } from "./actions";

export const dynamic = "force-dynamic";

function dateInputValue(date: Date | null): string {
  if (!date) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export default async function EditBuyerRfqPage({ params }: { params: { id: string } }) {
  const rfqId = Number.parseInt(params.id, 10);
  if (!Number.isInteger(rfqId) || rfqId <= 0) notFound();

  const session = await auth();
  if (!session?.user) redirect("/login");
  const user = await prisma.user.findUnique({
    where: { email: String((session.user as any).email).toLowerCase() },
    select: { id: true, role: true, status: true, buyerCompanyId: true },
  });
  if (!user || user.status !== "ACTIVE") redirect("/login");

  const policy = await getRfqEditPolicy(rfqId, {
    id: user.id,
    role: user.role,
    buyerCompanyId: user.buyerCompanyId,
  });
  if (!policy.canView) notFound();

  const rfq = await prisma.rFQ.findUnique({
    where: { id: rfqId },
    select: {
      id: true,
      title: true,
      rfqNo: true,
      status: true,
      deliveryDate: true,
      deliveryLocation: true,
      incoterm: true,
      items: {
        orderBy: { seq: "asc" },
        select: {
          id: true,
          seq: true,
          brandName: true,
          equipmentModel: true,
          productName: true,
          partNumberStr: true,
          quantity: true,
          unit: true,
          description: true,
        },
      },
    },
  });
  if (!rfq) notFound();

  if (!policy.canEdit) {
    return (
      <div className="p-4 sm:p-6">
        <Link href={`/dashboard/rfqs/${rfqId}`} className="text-sm text-gray-500 hover:text-blue-600">
          ← 返回询价详情
        </Link>
        <div className="mt-4 max-w-2xl rounded-lg border border-amber-200 bg-amber-50 p-5">
          <h1 className="text-lg font-bold text-amber-900">当前询价不能编辑</h1>
          <p className="mt-2 text-sm leading-6 text-amber-800">{policy.reason}</p>
          <p className="mt-2 text-xs leading-5 text-amber-700">
            本轮只允许在询价收集中、无报价、且无供应商查看或接受邀请时修改实质采购条件；不通过隐藏按钮代替服务端校验。
          </p>
          <Link
            href={`/dashboard/rfqs/${rfqId}`}
            className="mt-4 inline-block rounded border border-amber-300 bg-white px-4 py-2 text-sm text-amber-800 hover:bg-amber-100"
          >
            返回询价详情
          </Link>
        </div>
      </div>
    );
  }

  if (rfq.items.length === 0) {
    return (
      <div className="p-4 sm:p-6">
        <Link href={`/dashboard/rfqs/${rfqId}`} className="text-sm text-gray-500 hover:text-blue-600">
          ← 返回询价详情
        </Link>
        <div className="mt-4 max-w-2xl rounded-lg border bg-white p-5">
          <h1 className="text-lg font-bold">当前询价没有采购明细</h1>
          <p className="mt-2 text-sm text-gray-500">没有可编辑的 Item，本轮不新增或删除明细。</p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6">
      <Link href={`/dashboard/rfqs/${rfqId}`} className="text-sm text-gray-500 hover:text-blue-600">
        ← 返回询价详情
      </Link>
      <div className="mt-2">
        <h1 className="text-xl font-bold">编辑询价</h1>
        {rfq.rfqNo && <p className="mt-0.5 font-mono text-xs text-gray-400">{rfq.rfqNo}</p>}
      </div>

      <div className="mt-4 max-w-5xl rounded-lg border bg-white p-4 sm:p-5">
        <div className="mb-4 rounded border border-blue-200 bg-blue-50 px-3 py-2 text-xs leading-5 text-blue-800">
          仅修改采购字段，不改变询价状态、可见范围、联系方式和匹配供应商。件号修改后会重新校验可信知识库关联，不自动推断品牌、设备或替代关系。
        </div>
        <RfqEditForm
          rfqId={rfq.id}
          action={updateMyRfq.bind(null, rfq.id)}
          initial={{
            title: rfq.title,
            deliveryDate: dateInputValue(rfq.deliveryDate),
            deliveryLocation: rfq.deliveryLocation || "",
            incoterm: rfq.incoterm || "",
            items: rfq.items.map((item) => ({
              id: item.id,
              seq: item.seq,
              brandName: item.brandName || "",
              equipmentModel: item.equipmentModel || "",
              productName: item.productName || "",
              partNumber: item.partNumberStr || "",
              quantity: item.quantity,
              unit: item.unit,
              description: item.description || "",
            })),
          }}
        />
      </div>
    </div>
  );
}
