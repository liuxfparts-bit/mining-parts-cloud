/**
 * KPY-RELEASE-GATE-FIX-02 versioned compatibility runner.
 *
 * The original P2-1D file is intentionally unchanged and retains all of its
 * assertions.  Later C4 work extracted quote-write/upload/qualification/amount
 * modules and added a pre-item quote lookup.  This adapter supplies those new
 * production modules and shares the test's strict auth/Prisma doubles with the
 * native module loader.  It does not change an access expectation, skip a case,
 * or turn a rejected write into an accepted one.
 */
import vm from "node:vm";
import path from "node:path";
import { createRequire, type Module } from "node:module";

const nodeRequire = createRequire(__filename);
const projectRoot = path.resolve(__dirname, "../..");
const recordedVmModules = new Map<string, unknown>();

// Share the original VM test doubles with production modules loaded by the
// compatibility adapter.  Only modules explicitly required by the unchanged
// test sandbox are injected here.
const ModuleClass = nodeRequire("module") as typeof Module;
const originalLoad = (ModuleClass as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
})._load;
(ModuleClass as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
})._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (recordedVmModules.has(request)) return recordedVmModules.get(request);
  return originalLoad.call(this, request, parent, isMain);
};

let currentAuthUser: { id?: unknown; role?: unknown } | null = null;
const viewStub = new Proxy(function CompatViewStub() {
  return null;
}, {
  get: () => viewStub,
  apply: () => null,
});

function loadProjectModule(specifier: string): unknown {
  const relative = specifier.slice(2);
  const candidates = [
    path.join(projectRoot, "src", relative + ".ts"),
    path.join(projectRoot, "src", relative + ".tsx"),
    path.join(projectRoot, "src", relative, "index.ts"),
    path.join(projectRoot, "src", relative, "index.tsx"),
  ];
  let lastError: unknown;
  for (const file of candidates) {
    try {
      return nodeRequire(file);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function instrumentAuthModule(moduleExports: unknown): unknown {
  const authModule = moduleExports as { auth?: (...args: unknown[]) => Promise<unknown> };
  const originalAuth = authModule.auth;
  if (!originalAuth || (authModule as { __kpyCompat?: boolean }).__kpyCompat) return moduleExports;
  const quoteSession = loadProjectModule("@/lib/quote-session") as {
    recordQuoteSession: (userId: number, version: unknown) => void;
  };
  authModule.auth = async (...args: unknown[]) => {
    const session = await originalAuth(...args);
    const user = (session as { user?: { id?: unknown; role?: unknown; sessionVersion?: unknown } } | null)?.user;
    currentAuthUser = user ?? null;
    if (user) {
      quoteSession.recordQuoteSession(
        Number(user.id),
        user.sessionVersion ?? 0,
      );
    }
    return session;
  };
  Object.defineProperty(authModule, "__kpyCompat", { value: true });
  return moduleExports;
}

function augmentPrismaDouble(moduleExports: Record<string, unknown>): unknown {
  const prisma = ((moduleExports.prisma ?? moduleExports) as Record<string, unknown>);
  const user = (prisma.user ?? {}) as Record<string, unknown>;
  const originalFindUnique = user.findUnique as
    | ((args: unknown) => Promise<Record<string, unknown> | null>)
    | undefined;
  if (originalFindUnique) {
    user.findUnique = async (args: unknown) => {
      const row = await originalFindUnique(args);
      if (!row) return null;
      const supplier = (row.supplier ?? {}) as Record<string, unknown>;
      return {
        role: currentAuthUser?.role ?? "SUPPLIER",
        status: "ACTIVE",
        ...row,
        supplier: {
          verifiedStatus: "VERIFIED",
          approvedAt: new Date("2026-01-01T00:00:00.000Z"),
          approvedBy: 1,
          businessLicense: "compat-fixture-license",
          ...supplier,
        },
      };
    };
  }
  user.count = user.count ?? (async () => 0);
  prisma.user = user;

  // C4 qualification reads supplier trust fields independently of the account.
  if (!prisma.supplier) {
    prisma.supplier = {
      findUnique: async () => ({
        verifiedStatus: "VERIFIED",
        approvedAt: new Date("2026-01-01T00:00:00.000Z"),
        approvedBy: 1,
        businessLicense: "compat-fixture-license",
      }),
    };
  }

  // The operating-entry REAL gate postdates P2-1D.  Supply the missing fixture
  // precondition while preserving every visibility/matched-supplier result.
  const rfqModel = (prisma.rFQ ?? {}) as Record<string, unknown>;
  const originalRfqFindUnique = rfqModel.findUnique as
    | ((args: unknown) => Promise<Record<string, unknown> | null>)
    | undefined;
  if (originalRfqFindUnique) {
    rfqModel.findUnique = async (args: unknown) => {
      const row = await originalRfqFindUnique(args);
      return row ? { businessAuthenticity: "REAL", ...row } : null;
    };
    prisma.rFQ = rfqModel;
  }

  // C4 checks an existing quote binding before RFQ items.  P2-1D cases stop at
  // item validation/authorization and never enter the write transaction.
  if (!prisma.quote) {
    prisma.quote = {
      findFirst: async () => null,
      findMany: async () => [],
    };
  }
  return moduleExports;
}

const originalRunInNewContext = vm.runInNewContext;
// tsc's overloaded vm signature is narrower than this runtime wrapper.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(vm as any).runInNewContext = function patchedRunInNewContext(
  code: string,
  sandbox?: Record<string, unknown>,
  options?: unknown,
) {
  if (sandbox && typeof sandbox.require === "function") {
    const originalRequire = sandbox.require as (name: string) => unknown;
    sandbox.require = (name: string) => {
      try {
        const value = originalRequire(name);
        if (name === "@/lib/auth") {
          recordedVmModules.set(name, instrumentAuthModule(value));
        } else if (name === "@/lib/prisma" || name === "@/lib/db") {
          recordedVmModules.set(name, augmentPrismaDouble(value as Record<string, unknown>));
        } else {
          recordedVmModules.set(name, value);
        }
        return value;
      } catch (error) {
        if (name.startsWith("@/lib/")) {
          for (const seedName of ["@/lib/auth", "@/lib/prisma", "@/lib/db"]) {
            if (!recordedVmModules.has(seedName)) {
              try {
                const seedValue = originalRequire(seedName);
                const prepared = seedName === "@/lib/auth"
                  ? instrumentAuthModule(seedValue)
                  : seedName === "@/lib/prisma" || seedName === "@/lib/db"
                    ? augmentPrismaDouble(seedValue as Record<string, unknown>)
                    : seedValue;
                recordedVmModules.set(seedName, prepared);
              } catch {
                // The unchanged test may not provide every seed in every VM.
              }
            }
          }
          const value = loadProjectModule(name);
          recordedVmModules.set(name, value);
          return value;
        }
        if (name.startsWith("@/components/")) {
          return new Proxy({}, { get: () => viewStub });
        }
        throw error;
      }
    };
  }
  return arguments.length >= 3
    ? originalRunInNewContext.call(vm, code, sandbox, options as never)
    : originalRunInNewContext.call(vm, code, sandbox);
};

async function main(): Promise<void> {
  await import("../test-p2-1d-rfq-supplier-access");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
