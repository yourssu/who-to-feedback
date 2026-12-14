import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestEnv } from "./test-harness.ts";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";

async function loginAsAdmin(request: ReturnType<typeof createTestEnv>["request"]) {
  const setupRes = await request("/api/auth/setup", {
    method: "POST",
    body: {
      username: "admin",
      email: "admin@example.com",
      password: "password1234",
    },
  });
  assert.equal(setupRes.status, 201);
  const session = (await setupRes.json()) as { csrf_token: string };
  return {
    cookie: setupRes.headers.get("set-cookie")!.split(";")[0],
    csrfToken: session.csrf_token,
  };
}

function pinLogin(
  request: ReturnType<typeof createTestEnv>["request"],
  pinCode: string,
) {
  return request("/api/auth/reviewer/login", {
    method: "POST",
    body: { pin_code: pinCode },
    headers: { "CF-Connecting-IP": "203.0.113.7" },
  });
}

function delayLoginAttemptWrites(db: ReturnType<typeof createTestEnv>["db"]): void {
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (query: string) => {
    const statement = originalPrepare(query);
    if (!query.includes("INTO login_attempts")) {
      return statement;
    }
    const originalBind = statement.bind.bind(statement);
    statement.bind = (...values: unknown[]) => {
      const bound = originalBind(...values);
      const originalRun = bound.run.bind(bound);
      bound.run = async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return originalRun();
      };
      return bound;
    };
    return statement;
  };
}

describe("Login lockout under parallel attempts", () => {
  it("counts every failed attempt and locks out after a parallel burst", async () => {
    const { db, request } = createTestEnv();
    delayLoginAttemptWrites(db);

    const burst = await Promise.all(
      Array.from({ length: 10 }, (_, i) => pinLogin(request, String(100000 + i))),
    );
    assert.ok(burst.every((res) => res.status === 401));

    const row = db.rawDb
      .prepare("SELECT failures, locked_until FROM login_attempts")
      .get() as { failures: number; locked_until: number };
    assert.equal(row.failures, 10);
    assert.ok(row.locked_until > Date.now());

    const afterBurst = await pinLogin(request, "199999");
    assert.equal(afterBurst.status, 429);
  });
});

describe("Retrying failed deliveries", () => {
  it("skips PIN and reminder deliveries of a cycle that is no longer active", async () => {
    const { db, queuedMessages, request } = createTestEnv();
    const admin = await loginAsAdmin(request);

    db.rawDb.exec(`
      INSERT INTO members (id, name, email, created_at, updated_at)
      VALUES (1, '김철수', 'chulsoo@example.com', '${TIMESTAMP}', '${TIMESTAMP}');
      INSERT INTO cycles (id, title, status, start_at, end_at, created_at, updated_at)
      VALUES (1, '마감된 회차', 'COMPLETED', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z',
              '${TIMESTAMP}', '${TIMESTAMP}');
      INSERT INTO deliveries (id, cycle_id, member_id, report_id, delivery_type, status, dedupe_key,
                              attempts, error_message, created_at, updated_at)
      VALUES
        (1, 1, 1, NULL, 'REMINDER', 'FAILED', 'reminder:1:1:x', 1, '회차가 마감되어 리마인더 발송이 취소되었습니다.', '${TIMESTAMP}', '${TIMESTAMP}'),
        (2, 1, 1, NULL, 'PIN_ISSUE', 'FAILED', 'pin:1:1', 1, '회차가 마감되어 PIN 발송이 취소되었습니다.', '${TIMESTAMP}', '${TIMESTAMP}'),
        (3, 1, 1, NULL, 'REPORT', 'FAILED', 'report:1:rev:1', 1, 'Slack API 오류', '${TIMESTAMP}', '${TIMESTAMP}');
    `);

    const res = await request("/api/admin/cycles/1/deliveries/retry-failed", {
      method: "POST",
      cookie: admin.cookie,
      csrfToken: admin.csrfToken,
    });

    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { queued_count: 1 });
    assert.deepEqual(queuedMessages, [
      { job_type: "SEND_SLACK_DELIVERY", delivery_id: 3 },
    ]);
    const statuses = db.rawDb
      .prepare("SELECT id, status FROM deliveries ORDER BY id")
      .all()
      .map((row) => `${row.id}:${row.status}`);
    assert.deepEqual(statuses, ["1:FAILED", "2:FAILED", "3:PENDING"]);
  });
});
