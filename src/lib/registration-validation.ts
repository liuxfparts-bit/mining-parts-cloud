export type RegistrationInput = { company: string; contactName: string; phone: string; email: string; password: string; role: "BUYER" | "SUPPLIER"; token: string };
export type RegistrationResult = { ok: true; value: RegistrationInput } | { ok: false; message: string };
export function validateRegistration(body: unknown): RegistrationResult {
  const fail = (message: string): RegistrationResult => ({ ok: false, message });
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("注册信息格式错误");
  const input = body as Record<string, unknown>;
  const limits: Record<string, number> = { company: 200, contactName: 80, phone: 40, email: 254, token: 256 };
  const values: Record<string, string> = {};
  for (const key of Object.keys(limits)) {
    const raw = input[key] ?? "";
    if (typeof raw !== "string" || raw.length > limits[key]) return fail("注册字段类型或长度不正确");
    values[key] = raw.trim();
  }
  if (input.role !== "BUYER" && input.role !== "SUPPLIER") return fail("请选择采购商或供应商身份");
  if (!values.contactName || !values.phone || !values.email) return fail("请填写完整信息");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) return fail("请填写正确的邮箱");
  if (!/^[+()\d\s.\-]+$/.test(values.phone) || values.phone.replace(/\D/g, "").length < 5) return fail("请填写正确的手机号或 WhatsApp 号码");
  if (typeof input.password !== "string" || input.password.length < 8 || new TextEncoder().encode(input.password).length > 72 || !input.password.trim()) return fail("密码至少8位，且不能超过72字节");
  if (input.role === "SUPPLIER" && !values.company) return fail("供应商注册请填写企业全称");
  return { ok: true, value: { company: values.company, contactName: values.contactName, phone: values.phone, email: values.email.toLowerCase(), password: input.password, role: input.role, token: values.token } };
}
