/**
 * 账户管理员的卡时审批查询（只读）。
 *
 * 对应后端 v069 的账户范围端点（挂在 Protected 组，处理器内部按
 * 「平台管理员 OR 本账户管理员」授权）：
 *   GET /api/v1/approvalorder/pending/mine  待我审批（已带申请卡时与剩余额度）
 *   GET /api/v1/approvalorder/quota/mine    本账户本周额度概览（需 accountID）
 *
 * 刻意**不**使用 GET /api/v1/approvalorder/:id —— 那条只按 ID 查、不校验归属，
 * 会把别人的工单内容暴露给任何已登录用户。详情一律从 pending/mine 的结果里取，
 * 保证「看不到我不负责的申请」。
 */
import { z } from "zod";

import type { ToolContext, ToolSpec } from "../registry.js";
import { GuardError } from "../errors.js";

/** pending/mine 的单条结构（后端 accountPendingOrderResp） */
interface PendingEntry {
  order: {
    id: number;
    name?: string;
    type?: string;
    status?: string;
    createdAt?: string;
    creator?: { username?: string; nickname?: string };
    content?: {
      approvalorderReason?: string;
      gpuHours?: number;
      approvalorderExtensionHours?: number;
    };
  };
  accountID: number;
  requestedHours: number;
  remainingHours: number;
  remainingAfter: number;
  canApprove: boolean;
  blockReason?: string;
}

interface QuotaSummary {
  accountID: number;
  totalHours: number;
  allocatedHours: number;
  usedHours: number;
  remainingHours: number;
  unlimited: boolean;
  weekStart: string;
}

interface ReviewerAccount {
  id: number;
  name: string;
  nickname?: string;
}

const PENDING_PATH = "/api/v1/approvalorder/pending/mine";
const QUOTA_PATH = "/api/v1/approvalorder/quota/mine";
const GPU_HOURS_TYPE = "gpu-hours";
const PENDING_STATUS = "Pending";

const ACCOUNT_ADMIN_ROLE = 3;
/** 解析账户名的调用上限，避免一次工具调用打出几十个请求 */
const MAX_ACCOUNT_LOOKUPS = 10;

function hours(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(1)} 卡时` : "—";
}

function listPending(ctx: ToolContext): Promise<PendingEntry[]> {
  return listRaw(ctx).then((rows) => rows.filter(isGpuHours));
}

/**
 * 平台管理员的 pending/mine 会返回**所有类型**的待审工单（job / dataset / 卡时…），
 * 账户管理员则只拿到卡时申请。本组工具只处理卡时申请，因此统一在这里收口，
 * 避免把作业锁定或数据迁移工单当成卡时申请展示。
 */
function isGpuHours(entry: PendingEntry): boolean {
  const type = entry?.order?.type;
  const status = entry?.order?.status;
  return type === GPU_HOURS_TYPE && (status === undefined || status === PENDING_STATUS);
}

async function listRaw(ctx: ToolContext): Promise<PendingEntry[]> {
  const data = await ctx.client.request<PendingEntry[] | null>({ method: "GET", path: PENDING_PATH });
  return Array.isArray(data) ? data : [];
}

/**
 * 我担任管理员的账户（含数字 ID）。
 * `/api/v1/accounts` 只返回 name/nickname/role，不带 id，因此要再按 name 换一次详情。
 */
async function reviewerAccounts(ctx: ToolContext): Promise<ReviewerAccount[]> {
  const memberships = await ctx.client.request<
    Array<{ name?: string; nickname?: string; role?: number }> | null
  >({ method: "GET", path: "/api/v1/accounts" });
  const admins = (Array.isArray(memberships) ? memberships : []).filter(
    (m) => Number(m.role) === ACCOUNT_ADMIN_ROLE && m.name,
  );
  const out: ReviewerAccount[] = [];
  for (const member of admins.slice(0, MAX_ACCOUNT_LOOKUPS)) {
    try {
      const account = await ctx.client.request<{ id?: number; name?: string; nickname?: string }>({
        method: "GET",
        path: `/api/v1/accounts/by-name/${encodeURIComponent(String(member.name))}`,
      });
      if (account?.id) {
        out.push({
          id: Number(account.id),
          name: String(account.name ?? member.name),
          nickname: account.nickname ?? member.nickname,
        });
      }
    } catch {
      // 账户名只用于展示，取不到不影响额度与申请本身
    }
  }
  return out;
}

function label(account: ReviewerAccount | undefined, fallbackID: number): string {
  if (!account) return `账户 ${fallbackID}`;
  return account.nickname ? `${account.nickname}（${account.name}）` : account.name;
}

async function getQuota(ctx: ToolContext, accountID: number): Promise<QuotaSummary> {
  return ctx.client.request<QuotaSummary>({
    method: "GET",
    path: QUOTA_PATH,
    query: { accountID },
  });
}

/** 解析目标账户：显式传入就用传入值，否则要求「恰好一个」我可管理的账户 */
async function resolveAccountID(
  ctx: ToolContext,
  explicit: number | undefined,
): Promise<{ accountID: number; accounts: ReviewerAccount[] }> {
  const accounts = await reviewerAccounts(ctx);
  if (explicit !== undefined) {
    // 平台管理员可按后端规则查任意账户；账户管理员必须是自己管理的账户
    if (!ctx.client.isAdmin && !accounts.some((a) => a.id === explicit)) {
      const mine = accounts.map((a) => `${label(a, a.id)} → accountID=${a.id}`).join("；") || "（无）";
      throw new GuardError(
        `你不是账户 ${explicit} 的管理员（仅平台管理员或该账户管理员可查）。\n` +
          `当前你可管理的账户：${mine}`,
      );
    }
    return { accountID: explicit, accounts };
  }
  const only = accounts.length === 1 ? accounts[0] : undefined;
  if (only) return { accountID: only.id, accounts };
  if (accounts.length === 0) {
    throw new GuardError(
      "你不是任何账户的管理员，因此没有可审批的卡时申请与账户额度。\n" +
        "（平台管理员可以用 accountID 显式指定要查的账户。）" +
        (ctx.client.isAdmin ? "" : "\n若你确实需要审批本账户工单，请联系平台管理员把你的账号角色设为管理员。"),
    );
  }
  const list = accounts.map((a) => `${label(a, a.id)} → accountID=${a.id}`).join("；");
  throw new GuardError(`你管理多个账户，请用 accountID 指定要查哪一个：${list}`);
}

export const specs: ToolSpec[] = [
  {
    name: "crater_gpu_reviewer_pending",
    group: "gpuquota",
    title: "待我审批的卡时申请（本账户）",
    description:
      "列出「当前身份担任管理员的账户」里待审批的卡时申请，每条带申请人、申请卡时数、" +
      "账户本周剩余可批，以及批准后剩余（remainingAfter）和能否批准（canApprove / blockReason）。\n\n" +
      "服务端已按账户成员关系过滤：只返回我有权审批的申请，不含其他成员的私有工单。\n" +
      "注意：待审批工单尚未占用额度 —— 只有批准时才从账户本周额度里分配。",
    method: "GET",
    path: PENDING_PATH,
    scope: "self",
    readOnly: true,
    input: {},
    run: async (args, ctx) => {
      const pending = await listPending(ctx);
      const accounts = await reviewerAccounts(ctx);
      const nameOf = (id: number) => label(accounts.find((a) => a.id === id), id);
      const items = pending.map((p) => ({
        orderID: p.order.id,
        accountID: p.accountID,
        account: nameOf(p.accountID),
        applicant: p.order.creator?.nickname || p.order.creator?.username || "—",
        createdAt: p.order.createdAt,
        requestedHours: p.requestedHours,
        remainingHours: p.remainingHours,
        remainingAfter: p.remainingAfter,
        canApprove: p.canApprove,
        blockReason: p.blockReason,
      }));
      return { total: items.length, items };
    },
    format: (data) => {
      const payload = data as { total: number; items: unknown[] };
      const rows = (payload.items ?? []) as Array<Record<string, unknown>>;
      const head = `待审批 ${payload.total} 条（待审批尚未占用额度，批准时才分配）：`;
      if (!rows.length) return `${head}\n（暂无待审批的卡时申请）`;
      const body = rows.map((r) =>
        [
          `- 工单 ${r.orderID}｜${r.account}`,
          `  申请人 ${r.applicant}｜申请 ${hours(Number(r.requestedHours))}`,
          `  剩余可批 ${hours(Number(r.remainingHours))} → 批准后 ${hours(Number(r.remainingAfter))}`,
          r.canApprove ? "  可批准" : `  不可批准：${r.blockReason ?? "额度不足或需他人审批"}`,
          r.createdAt ? `  提交于 ${r.createdAt}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
      return `${head}\n${body.join("\n")}`;
    },
  },
  {
    name: "crater_gpu_reviewer_detail",
    group: "gpuquota",
    title: "卡时申请详情（本账户，审批前核对）",
    description:
      "按工单 ID 查看一条待我审批的卡时申请的完整内容：申请用途、申请卡时、申请人、提交时间、" +
      "账户本周额度（总额/已分配/实耗/剩余可批）以及批准后的预计剩余。\n\n" +
      "只在我有权审批的范围内可查：工单必须出现在 pending/mine 结果中（本账户成员提交且仍待审批），" +
      "否则返回拒绝原因。它**不会**去调只用 ID 查的通用接口，因此看不到别人的工单。",
    method: "GET",
    path: PENDING_PATH,
    scope: "self",
    readOnly: true,
    input: {
      orderID: z.number().int().min(1).describe("工单 ID（来自 crater_gpu_reviewer_pending 的 orderID）"),
    },
    run: async (args, ctx) => {
      const orderID = Number(args.orderID);
      const pending = await listPending(ctx);
      const entry = pending.find((p) => Number(p.order.id) === orderID);
      if (!entry) {
        // 只列出可审批的 ID，不泄露「存在但无权查看」的工单内容
        const ids = pending.map((p) => p.order.id).slice(0, 20);
        throw new GuardError(
          `工单 ${orderID} 不在你可审批的列表中（可能已审批、已被取消、类型不是卡时申请，或申请人不属于你管理的账户）。\n` +
            (ids.length ? `当前可审批的工单：${ids.map((id) => `#${id}`).join("、")}` : "当前没有可审批的工单。"),
        );
      }
      const accounts = await reviewerAccounts(ctx);
      const account = accounts.find((a) => a.id === entry.accountID);
      let quota: QuotaSummary | undefined;
      let quotaError: string | undefined;
      try {
        quota = await getQuota(ctx, entry.accountID);
      } catch (err) {
        quotaError = err instanceof Error ? err.message : String(err);
      }
      return {
        accountID: entry.accountID,
        account: label(account, entry.accountID),
        orderID: entry.order.id,
        orderName: entry.order.name,
        type: entry.order.type,
        status: entry.order.status,
        createdAt: entry.order.createdAt,
        applicant: entry.order.creator?.nickname || entry.order.creator?.username || "—",
        reason: entry.order.content?.approvalorderReason ?? "",
        requestedHours: entry.requestedHours,
        canApprove: entry.canApprove,
        blockReason: entry.blockReason,
        remainingHours: entry.remainingHours,
        remainingAfter: entry.remainingAfter,
        quota,
        quotaError,
      };
    },
    format: (data) => {
      const d = data as Record<string, any>;
      const quota = d.quota as QuotaSummary | undefined;
      const lines = [
        `工单 ${d.orderID}｜${d.account}`,
        `名称：${d.orderName ?? "—"}`,
        `状态：${d.status ?? "—"}（待审批，尚未占用额度）`,
        `申请人：${d.applicant}`,
        d.createdAt ? `提交时间：${d.createdAt}` : "",
        `申请卡时：${hours(Number(d.requestedHours))}`,
        `用途说明：${d.reason || "（未填写）"}`,
        "",
        "账户本周额度：",
      ].filter(Boolean) as string[];
      if (quota) {
        lines.push(
          `  总额度 ${quota.unlimited ? "不限" : hours(quota.totalHours)}` +
            `｜已分配 ${hours(quota.allocatedHours)}` +
            `｜实耗 ${hours(quota.usedHours)}` +
            `｜剩余可批 ${quota.unlimited ? "不限" : hours(quota.remainingHours)}`,
          `  批准后剩余可批（预计）${hours(Number(d.remainingAfter))}`,
          `  统计周 ${quota.weekStart}`,
        );
      } else {
        lines.push(`  额度读取失败：${d.quotaError ?? "未知原因"}`, `  批准后剩余可批（预计）${hours(Number(d.remainingAfter))}`);
      }
      lines.push(
        "",
        d.canApprove ? "结论：可以批准。" : `结论：不可批准 —— ${d.blockReason ?? "额度不足或需他人审批"}`,
      );
      return lines.join("\n");
    },
  },
  {
    name: "crater_gpu_reviewer_quota",
    group: "gpuquota",
    title: "本账户本周审批额度（总额/已分配/剩余可批）",
    description:
      "查询本账户本周可用于审批的卡时总额度、已分配、实耗与剩余可批。\n\n" +
      "不传 accountID 时自动用于「你恰好管理一个账户」的情形；管理多个账户或平台管理员请显式指定。\n" +
      "口径：已分配 = 已批准发放给成员的卡时（审批通过时占用）；实耗 = 成员实际用掉的部分；" +
      "剩余可批 = 总额 − 已分配。默认每周 20 卡时，平台管理员按周调整，不结转。",
    method: "GET",
    path: QUOTA_PATH,
    scope: "self",
    readOnly: true,
    input: {
      accountID: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("账户数字 ID；不传则在你恰好管理一个账户时自动推断"),
    },
    run: async (args, ctx) => {
      const explicit = args.accountID === undefined ? undefined : Number(args.accountID);
      const { accountID, accounts } = await resolveAccountID(ctx, explicit);
      const quota = await getQuota(ctx, accountID);
      return { account: label(accounts.find((a) => a.id === accountID), accountID), quota };
    },
    format: (data) => {
      const d = data as { account: string; quota: QuotaSummary };
      const q = d.quota;
      const unlimited = q.unlimited;
      return [
        `${d.account}（accountID=${q.accountID}）本周审批额度：`,
        `  总额度   ${unlimited ? "不限" : hours(q.totalHours)}`,
        `  已分配   ${hours(q.allocatedHours)}（已批准发放给成员）`,
        `  实耗     ${hours(q.usedHours)}（成员实际用掉）`,
        `  剩余可批 ${unlimited ? "不限" : hours(q.remainingHours)}`,
        `  统计周   ${q.weekStart}`,
        "",
        "待审批的申请不计入已分配；只有在批准时才会从剩余可批里分配。",
      ].join("\n");
    },
  },
];
