import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import { can } from "@/lib/auth/rbac";

const state = vi.hoisted(() => ({
  session: {} as Record<string, unknown>,
  statements: [] as string[],
  createdBy: "someone-else",
}));

vi.mock("@/db/client", () => ({
  withTenant: async (_tenantId: string, fn: (tx: any) => Promise<unknown>) => {
    const dialect = new PgDialect();
    const chain = (rows: unknown[]) => {
      const c: any = { from: () => c, where: () => c, limit: () => c, set: () => c, returning: () => c, values: () => c };
      c.then = (resolve: (r: unknown[]) => void) => resolve(rows);
      return c;
    };
    return fn({
      async execute(query: any) {
        state.statements.push(dialect.sqlToQuery(query).sql);
        return { rows: [{ "?column?": 1 }] };
      },
      select: () => chain([{ id: "a1", createdBy: state.createdBy, createdByUserId: state.createdBy, publishedAt: new Date() }]),
      insert: () => chain([{ id: "f1" }]),
      update: () => chain([{ id: "a1" }]),
      delete: () => chain([]),
    });
  },
}));
vi.mock("@/lib/auth/session", () => ({ requireSession: async () => state.session }));
vi.mock("@/lib/auth/license", () => ({ assertActiveLicense: async () => {} }));
vi.mock("@/lib/audit", () => ({ recordAudit: async () => {}, clientMetaFromHeaders: () => ({}) }));
vi.mock("@/lib/announcements/notify", () => ({ notifyAnnouncementPublished: async () => 0 }));
vi.mock("@/lib/storage/s3", () => ({ putObject: async () => {}, deleteObject: async () => {} }));

const ADD = "announcement.add";
const EDIT = "announcement.edit";

/** An RM; `granted` is the custom permission list the owner ticked for them. */
function signIn(granted: string[] = [], roles: string[] = ["rm"]) {
  state.session = { tenantId: "t", userId: "me", branchId: null, roles, permissions: granted };
}

const json = (method: string, body?: unknown) =>
  new NextRequest("http://localhost/api/announcements", { method, body: body ? JSON.stringify(body) : undefined });
const params = { params: Promise.resolve({ id: "a1" }) };
const notice = { title: "Office closed", body: "Closed on Friday." };

async function post(extra: Record<string, unknown> = {}) {
  const { POST } = await import("@/app/api/announcements/route");
  return (await POST(json("POST", { ...notice, ...extra }))).status;
}
async function patch() {
  const { PATCH } = await import("@/app/api/announcements/[id]/route");
  return (await PATCH(json("PATCH", { title: "Changed" }), params)).status;
}
async function remove() {
  const { DELETE } = await import("@/app/api/announcements/[id]/route");
  return (await DELETE(json("DELETE"), params)).status;
}
async function attach() {
  const { POST } = await import("@/app/api/announcements/[id]/attachments/route");
  const form = new FormData();
  form.append("file", new File(["x"], "note.txt"));
  return (await POST(new NextRequest("http://localhost/a", { method: "POST", body: form }), params)).status;
}

beforeEach(() => {
  state.statements.length = 0;
  state.createdBy = "someone-else";
});

describe("announcement rights", () => {
  it("defaults to owner and branch head, and can be ticked for anyone", () => {
    for (const cap of [ADD, EDIT] as const) {
      expect(can(["owner"], cap)).toBe(true);
      expect(can(["branch_head"], cap)).toBe(true);
      expect(can(["rm"], cap)).toBe(false);
      expect(can(["rm"], cap, [cap])).toBe(true);
      expect(can(["branch_head"], cap, ["task.view.assigned"])).toBe(false);
    }
  });

  it("refuses someone with neither right", async () => {
    signIn();
    expect(await post()).toBe(403);
    expect(await patch()).toBe(403);
    expect(await remove()).toBe(403);
    expect(await attach()).toBe(403);
  });

  it("add: posts, but cannot draft, change or delete", async () => {
    signIn([ADD]);
    expect(await post()).toBe(201);
    expect(await post({ publishNow: false })).toBe(403);
    expect(await patch()).toBe(403);
    expect(await remove()).toBe(403);
  });

  it("add: attaches files only to a notice they posted", async () => {
    signIn([ADD]);
    expect(await attach()).toBe(403);
    state.createdBy = "me";
    expect(await attach()).toBe(201);
  });

  it("edit: changes, deletes and attaches, but cannot post", async () => {
    signIn([EDIT]);
    expect(await patch()).toBe(200);
    expect(await remove()).toBe(200);
    expect(await attach()).toBe(201);
    expect(await post()).toBe(403);
  });

  it("keeps a branch head as before", async () => {
    signIn([], ["branch_head"]);
    expect(await post({ publishNow: false })).toBe(201);
    expect(await patch()).toBe(200);
    expect(await attach()).toBe(201);
  });

  it("limits a reader to notices aimed at them; an editor sees drafts too", async () => {
    const { canViewAnnouncement } = await import("@/lib/announcements/access");
    const { withTenant } = await import("@/db/client");
    for (const granted of [[], [EDIT]]) {
      signIn(granted);
      await withTenant("t", (tx) => canViewAnnouncement(tx, state.session as any, "a1"));
    }
    const [reader, editor] = state.statements;
    expect(reader).toContain("a.published_at IS NOT NULL");
    expect(reader).toContain("a.desk_id IS NULL");
    expect(editor).not.toContain("a.published_at IS NOT NULL");
  });
});
