export default function RelationEvidenceGuidance({ kind }: { kind: "fitment" | "xref" }) {
  return (
    <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900">
      <div className="font-medium">证据填写说明</div>
      <ul className="mt-2 list-disc space-y-1.5 pl-5">
        <li><span className="font-medium">证据摘要：</span>请说明这份资料证明了什么设备适配或件号对应关系。</li>
        <li><span className="font-medium">来源引用：</span>请填写资料名称、来源及可定位位置；有编号、版本、页码、图号则填写，没有则如实说明。</li>
        <li><span className="font-medium">证据附件：</span>上传可合法提供的手册节选、配件图、检测报告、测量记录或其他支持材料。</li>
      </ul>

      {kind === "fitment" ? (
        <div className="mt-3 rounded border border-blue-200 bg-white p-3 text-xs text-gray-700">
          <div className="font-medium text-blue-900">设备适配示例</div>
          <p className="mt-1"><span className="font-medium">证据摘要：</span>《7LS-6 采煤机备件手册》的适用机型页列出件号 501056 用于 7LS-6；未说明可直接替换其他件号。</p>
          <p className="mt-1"><span className="font-medium">来源引用：</span>《JOY 7LS-6 备件手册》第 3 章第 12 页，适用机型表第 5 行；如无版本号，请写明“供应商提供 PDF，第 12 页”。</p>
          <p className="mt-1"><span className="font-medium">证据附件：</span>该手册适用机型页节选，或设备铭牌照片、安装位置照片、测量记录。</p>
        </div>
      ) : (
        <div className="mt-3 rounded border border-blue-200 bg-white p-3 text-xs text-gray-700">
          <div className="font-medium text-blue-900">替代件关系示例</div>
          <p className="mt-1"><span className="font-medium">证据摘要：</span>《XX 交叉引用表》第 5 行把件号 A 与件号 B 列为替代关系，但安装方向相反，需同时更换密封圈；不主张可直接互换。</p>
          <p className="mt-1"><span className="font-medium">来源引用：</span>《XX 交叉引用表》2026 版第 5 页第 18 行，图号 XX-03；没有版本号或页码时，如实写明文件名称和可定位位置。</p>
          <p className="mt-1"><span className="font-medium">证据附件：</span>该交叉引用表相关页节选，或配件图、检测报告、尺寸测量记录。</p>
        </div>
      )}

      <div className="mt-3 space-y-1 text-xs text-blue-900">
        <p><span className="font-medium">设备适配不等于可直接互换。</span>设备适配只说明该件号可用于该设备；替代件关系也不等于可直接互换，只有管理员核对后确认“可直接互换”才会公开该级别。</p>
        <p>不强制要求所有证据都必须来自原厂手册。手册节选、配件图、检测报告、测量记录、供应商技术确认等可合法提供的材料均可，但必须能追溯到名称、来源和位置，并接受管理员核对。</p>
      </div>
    </div>
  );
}
