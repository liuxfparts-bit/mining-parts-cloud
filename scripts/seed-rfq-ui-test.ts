import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();
const PASSWORD = "KpyTest#2026";

function daysFromNow(days: number): Date {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

async function main() {
  // The target database is a dedicated local PostgreSQL database for this task.
  await prisma.quoteItem.deleteMany();
  await prisma.quote.deleteMany();
  await prisma.rFQInvitation.deleteMany();
  await prisma.rFQItem.deleteMany();
  await prisma.rFQ.deleteMany();
  await prisma.user.deleteMany();
  await prisma.buyerCompany.deleteMany();
  await prisma.supplier.deleteMany();

  const passwordHash = await bcrypt.hash(PASSWORD, 10);

  const companyA = await prisma.buyerCompany.create({
    data: { companyName: "矿配云采购测试 A", verifiedStatus: "VERIFIED", level: "NORMAL" },
  });
  const companyB = await prisma.buyerCompany.create({
    data: { companyName: "矿配云采购测试 B", verifiedStatus: "VERIFIED", level: "NORMAL" },
  });

  const buyerA = await prisma.user.create({
    data: {
      email: "buyer-a@kpy-test.local",
      name: "采购测试 A",
      passwordHash,
      role: "BUYER",
      buyerCompanyId: companyA.id,
      isOwner: true,
      status: "ACTIVE",
      emailVerified: new Date(),
      company: companyA.companyName,
    },
  });
  const buyerB = await prisma.user.create({
    data: {
      email: "buyer-b@kpy-test.local",
      name: "采购测试 B",
      passwordHash,
      role: "BUYER",
      buyerCompanyId: companyB.id,
      isOwner: true,
      status: "ACTIVE",
      emailVerified: new Date(),
      company: companyB.companyName,
    },
  });
  await prisma.buyerCompany.update({ where: { id: companyA.id }, data: { ownerUserId: buyerA.id } });
  await prisma.buyerCompany.update({ where: { id: companyB.id }, data: { ownerUserId: buyerB.id } });

  const suppliers = [] as { id: number; name: string }[];
  for (let i = 1; i <= 5; i++) {
    const supplier = await prisma.supplier.create({
      data: {
        slug: `rfq-test-supplier-${i}`,
        name: `矿配云测试供应商 ${i}`,
        shortName: `测试供应商${i}`,
        province: i === 2 ? "江苏" : "山西",
        city: i === 2 ? "徐州" : "朔州",
        mainBusiness: "矿用设备配件",
        verifiedStatus: "VERIFIED",
        memberLevel: "GOLD",
      },
    });
    suppliers.push({ id: supplier.id, name: supplier.name });
  }
  await prisma.user.create({
    data: {
      email: "supplier-1@kpy-test.local",
      name: "供应商测试 1",
      passwordHash,
      role: "SUPPLIER",
      supplierId: suppliers[0].id,
      status: "ACTIVE",
      emailVerified: new Date(),
    },
  });

  const itemSeeds = [
    {
      seq: 1,
      brandName: "JOY",
      equipmentModel: "7LS-6 采煤机",
      productName: "牵引电机",
      partNumberStr: "100358221",
      quantity: 2,
      unit: "台",
      description: "原厂替换件，需提供铭牌照片",
    },
    {
      seq: 2,
      brandName: "Komatsu",
      equipmentModel: "PC8000",
      productName: "风扇马达",
      partNumberStr: "501056",
      quantity: 1,
      unit: "件",
      description: null,
    },
    {
      seq: 3,
      brandName: "CAT",
      equipmentModel: "992K",
      productName: "风扇马达总成",
      partNumberStr: "CL210",
      quantity: 3,
      unit: "件",
      description: "含密封件",
    },
    {
      seq: 4,
      brandName: "Sandvik",
      equipmentModel: "LH514",
      productName: "液压泵",
      partNumberStr: "016-15015",
      quantity: 1,
      unit: "台",
      description: null,
    },
  ];

  async function createRfq(input: {
    title: string;
    companyId: number;
    userId: number;
    visibility: string;
    status: string;
  }) {
    const rfq = await prisma.rFQ.create({
      data: {
        title: input.title,
        userID: input.userId,
        companyID: input.companyId,
        brandName: itemSeeds[0].brandName,
        equipmentModel: itemSeeds[0].equipmentModel,
        productName: itemSeeds[0].productName,
        partNumberStr: itemSeeds[0].partNumberStr,
        quantity: itemSeeds[0].quantity,
        unit: itemSeeds[0].unit,
        description: itemSeeds[0].description || "",
        deliveryDate: daysFromNow(30),
        deliveryLocation: "山西省朔州市机电城",
        incoterm: "FOB",
        contactName: "采购测试",
        contactPhone: "13800000000",
        contactEmail: "buyer@kpy-test.local",
        visibility: input.visibility,
        status: input.status,
        businessAuthenticity: "REAL",
        rfqNo: `TEST-RFQ-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      },
    });
    const items = [];
    for (const seed of itemSeeds) {
      items.push(await prisma.rFQItem.create({ data: { ...seed, rfqId: rfq.id } }));
    }
    return { rfq, items };
  }

  async function createQuote(input: {
    rfqId: number;
    supplierId: number;
    status?: string;
    items: {
      rfqItemId: number;
      unitPrice: number;
      currency: string;
      quantity: number;
      leadTime?: string | null;
      quality?: string | null;
      moq?: number | null;
      stockStatus?: string | null;
      remarks?: string | null;
    }[];
    remarks?: string | null;
    incoterm?: string | null;
  }) {
    const currency = input.items[0]?.currency || "CNY";
    return prisma.quote.create({
      data: {
        rfqId: input.rfqId,
        supplierId: input.supplierId,
        currency,
        status: input.status || "PENDING",
        businessAuthenticity: "REAL",
        quotedCount: input.items.length,
        incoterm: input.incoterm || "FOB",
        remarks: input.remarks || null,
        items: {
          create: input.items.map((item) => ({
            rfqItemId: item.rfqItemId,
            unitPrice: item.unitPrice,
            currency: item.currency,
            quantity: item.quantity,
            leadTime: item.leadTime || null,
            quality: item.quality || null,
            moq: item.moq ?? null,
            stockStatus: item.stockStatus || null,
            remarks: item.remarks || null,
          })),
        },
      },
    });
  }

  // A0: 4 项采购明细，0 报价；允许编辑。
  const a0 = await createRfq({
    title: "UI-A0｜4项采购明细，0报价",
    companyId: companyA.id,
    userId: buyerA.id,
    visibility: "PUBLIC",
    status: "COLLECTING",
  });

  // A1: 1 家供应商只报 Item 1、2，Item 3、4 必须继续显示待报价。
  const a1 = await createRfq({
    title: "UI-A1｜部分报价：仅报 Item 1-2",
    companyId: companyA.id,
    userId: buyerA.id,
    visibility: "PUBLIC",
    status: "QUOTED",
  });
  await createQuote({
    rfqId: a1.rfq.id,
    supplierId: suppliers[0].id,
    items: [
      {
        rfqItemId: a1.items[0].id,
        unitPrice: 120,
        currency: "CNY",
        quantity: 2,
        leadTime: "3-5天",
        quality: "OEM",
        moq: 1,
        stockStatus: "IN_STOCK",
        remarks: "含税，朔州仓自提",
      },
      {
        rfqItemId: a1.items[1].id,
        unitPrice: 80,
        currency: "CNY",
        quantity: 1,
        leadTime: "2周",
        quality: "AFTERMARKET",
        moq: 1,
        stockStatus: "MADE_TO_ORDER",
        remarks: null,
      },
    ],
  });
  await prisma.quote.create({
    data: {
      rfqId: a1.rfq.id,
      supplierId: suppliers[4].id,
      currency: "CNY",
      status: "WITHDRAWN",
      businessAuthenticity: "REAL",
      quotedCount: 1,
      items: {
        create: {
          rfqItemId: a1.items[2].id,
          unitPrice: 95,
          currency: "CNY",
          quantity: 3,
          leadTime: "10天",
        },
      },
    },
  });
  await prisma.rFQInvitation.create({
    data: {
      rfqId: a1.rfq.id,
      supplierId: suppliers[0].id,
      token: "rfq-ui-a1-s1",
      status: "QUOTED",
      businessAuthenticity: "REAL",
    },
  });

  // A2: 4 家同币种报价，验证排序、前三条与展开。
  const a2 = await createRfq({
    title: "UI-A2｜4家同币种报价，展开全部",
    companyId: companyA.id,
    userId: buyerA.id,
    visibility: "PUBLIC",
    status: "QUOTED",
  });
  const a2Prices = [
    { supplier: suppliers[0], price: 100, leadTime: "3-5天", quality: "OEM", remarks: "原厂现货" },
    { supplier: suppliers[1], price: 80, leadTime: null, quality: "OEM_COMPATIBLE", remarks: null },
    { supplier: suppliers[2], price: 90, leadTime: "2周", quality: "AFTERMARKET", remarks: "含运费" },
    { supplier: suppliers[3], price: 70, leadTime: null, quality: null, remarks: null },
  ];
  for (let index = 0; index < a2Prices.length; index++) {
    const entry = a2Prices[index];
    await createQuote({
      rfqId: a2.rfq.id,
      supplierId: entry.supplier.id,
      items:
        index === 0
          ? [
              {
                rfqItemId: a2.items[0].id,
                unitPrice: entry.price,
                currency: "CNY",
                quantity: 2,
                leadTime: entry.leadTime,
                quality: entry.quality,
                remarks: entry.remarks,
                stockStatus: "IN_STOCK",
                moq: 1,
              },
              {
                rfqItemId: a2.items[1].id,
                unitPrice: 60,
                currency: "CNY",
                quantity: 1,
                leadTime: "5天",
                quality: "OEM",
              },
            ]
          : [
              {
                rfqItemId: a2.items[0].id,
                unitPrice: entry.price,
                currency: "CNY",
                quantity: 2,
                leadTime: entry.leadTime,
                quality: entry.quality,
                remarks: entry.remarks,
                stockStatus: "IN_STOCK",
                moq: 1,
              },
            ],
    });
  }

  // A3: CNY 与 USD 分组，不在不同币种间混排。
  const a3 = await createRfq({
    title: "UI-A3｜不同币种分组",
    companyId: companyA.id,
    userId: buyerA.id,
    visibility: "PUBLIC",
    status: "QUOTED",
  });
  await createQuote({
    rfqId: a3.rfq.id,
    supplierId: suppliers[0].id,
    items: [
      { rfqItemId: a3.items[0].id, unitPrice: 100, currency: "CNY", quantity: 2, leadTime: "7天", quality: "OEM" },
    ],
  });
  await createQuote({
    rfqId: a3.rfq.id,
    supplierId: suppliers[1].id,
    items: [
      { rfqItemId: a3.items[0].id, unitPrice: 20, currency: "USD", quantity: 1, leadTime: "15天", quality: "OEM_COMPATIBLE" },
    ],
  });
  await createQuote({
    rfqId: a3.rfq.id,
    supplierId: suppliers[2].id,
    items: [
      { rfqItemId: a3.items[0].id, unitPrice: 90, currency: "CNY", quantity: 1, leadTime: "2周", quality: "AFTERMARKET" },
    ],
  });

  // A4: 已有报价，编辑必须被服务端拒绝。
  const a4 = await createRfq({
    title: "UI-A4｜已有报价，禁止实质编辑",
    companyId: companyA.id,
    userId: buyerA.id,
    visibility: "PUBLIC",
    status: "QUOTED",
  });
  await createQuote({
    rfqId: a4.rfq.id,
    supplierId: suppliers[0].id,
    items: [
      { rfqItemId: a4.items[0].id, unitPrice: 150, currency: "CNY", quantity: 2, leadTime: "6天", quality: "OEM" },
    ],
  });

  // A5: 邀请已被查看但尚未报价，禁止静默改采购条件。
  const a5 = await createRfq({
    title: "UI-A5｜供应商已查看邀请，禁止静默编辑",
    companyId: companyA.id,
    userId: buyerA.id,
    visibility: "PUBLIC",
    status: "COLLECTING",
  });
  await prisma.rFQInvitation.create({
    data: {
      rfqId: a5.rfq.id,
      supplierId: suppliers[0].id,
      token: "rfq-ui-a5-s1",
      status: "VIEWED",
      viewedAt: new Date(),
      businessAuthenticity: "REAL",
    },
  });

  // A6: 私有询价不提供复制公开链接。
  const a6 = await createRfq({
    title: "UI-A6｜私有询价，不提供复制链接",
    companyId: companyA.id,
    userId: buyerA.id,
    visibility: "PRIVATE",
    status: "COLLECTING",
  });

  // B1: 另一个采购企业的询价，验证采购商间隔离。
  const b1 = await createRfq({
    title: "UI-B1｜另一采购企业的询价",
    companyId: companyB.id,
    userId: buyerB.id,
    visibility: "PUBLIC",
    status: "QUOTED",
  });
  await createQuote({
    rfqId: b1.rfq.id,
    supplierId: suppliers[0].id,
    items: [
      { rfqItemId: b1.items[0].id, unitPrice: 999, currency: "CNY", quantity: 1, leadTime: "1天", quality: "OEM" },
    ],
  });

  console.log(
    "RESULTS_JSON=" +
      JSON.stringify({
        credentials: {
          buyerA: "buyer-a@kpy-test.local",
          buyerB: "buyer-b@kpy-test.local",
          supplier1: "supplier-1@kpy-test.local",
          password: PASSWORD,
        },
        rfqs: {
          a0: a0.rfq.id,
          a1: a1.rfq.id,
          a2: a2.rfq.id,
          a3: a3.rfq.id,
          a4: a4.rfq.id,
          a5: a5.rfq.id,
          a6: a6.rfq.id,
          b1: b1.rfq.id,
        },
        items: {
          a0: a0.items.map((i) => i.id),
          a1: a1.items.map((i) => i.id),
          a2: a2.items.map((i) => i.id),
        },
        suppliers,
      })
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
